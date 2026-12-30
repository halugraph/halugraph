# Troubleshooting

Something does not work? Find the symptom below. If nothing here helps, ask the agent in the Agent
panel — it can read your graph, the compile's `plan.md` and `build.log`.

## The agent does not connect

The agent chip stays grey and the Agent panel says *no agent*.

Started it with **Start agent**? Press **Open its terminal** and look: the first time, the agent asks
there whether you trust the folder — in Claude Code select **Yes, I trust this folder** with the arrow
keys (newer versions select *No, exit* first: `Enter` alone then closes it). OpenCode asks no such question,
but while no model is set up halugraph starts it without the first prompt: it waits for you to type `/connect`,
sign in and type the sentence the card shows. See
[Terminal and agent launcher › When something does not work](terminal-and-agents.md#when-something-does-not-work)
for the launcher's own problems (terminal not available, *Not installed*, Codex's sandbox). Then:

1. Is the agent running **in the project folder**? `pwd` in its terminal must print the folder
   that contains `.hlg` and `AGENTS.md`. (**Start agent** always starts it there.)
2. Did you tell it **"Read AGENTS.md and strictly follow it."**? Without that it is just a chat.
3. Is halugraph running for **this** project? Otherwise the agent says *halugraph is not running*
   (its first `tools/cmd/halugraph-client hello` fails, or its halugraph MCP tools say so) — start
   `halugraph <folder>`. The agent waits for it a while (several minutes) and notices by itself once
   halugraph runs — with MCP its halugraph tools appear too; if it gave up in the meantime, tell it to try
   again.
4. Is Python installed? The command-line client needs Python 3.8 or newer (`python3 --version`; on
   Windows `python --version`). Without one the agent reports exit code 127 — see
   [The agent says Python is missing](#the-agent-says-python-is-missing).
5. Did the agent ask for permission in its terminal? `.claude/settings.json` (Claude Code),
   `.codex/config.toml` / `.codex/rules/` (Codex, once you trusted the folder) and `opencode.json`
   (OpenCode) pre-approve halugraph's MCP tools and the client, but if you changed them the agent may be
   waiting for you to allow a command or a tool.
6. On Windows: does Claude Code have Git Bash? It runs halugraph's commands with it — see
   [The agent runs its commands in PowerShell](#the-agent-runs-its-commands-in-powershell) (OpenCode:
   [OpenCode runs its commands in PowerShell or WSL](#opencode-runs-its-commands-in-powershell-or-wsl)).

The agent counts as connected once it said hello — connected via MCP, as long as it runs (it
disappears at once when it quits); on the command-line client, while it is waiting for work and for 90
seconds after its last request. A long step (a big `npm install`) can make the chip say *connected*
instead of *waiting* — that is fine. Client commands you run yourself in a terminal (`ping`, `graphs`),
and `claude mcp list`, do not count as an agent.

## The agent stopped responding

* Look at its terminal (**Open its terminal** in the Agent panel): did the session end, hit a limit,
  or wait for a permission prompt?
* Pressed `Esc` in its terminal? That interrupts the agent, also while it waits for halugraph. In Claude
  Code nothing is lost (the event goes back to the queue): type *continue* in its terminal.
* Start it again (**Start agent**, or `claude` / `codex` / `opencode` and the same sentence). Nothing is lost —
  events wait in the queue, and the agent's memory is in `agents/memory.md`.
* If it forgot what it was doing, tell it: *"Re-read AGENTS.md and continue."*

## OpenCode asks before every command

The project's `opencode.json` lets OpenCode run the loop's commands without asking
([OpenCode's permissions](agent.md#opencodes-permissions)). When it asks for every one, a rule that comes
**after** the project's is in the way:

* a `bash` (or `edit`) rule under `agent.build.permission` in your own OpenCode settings,
  `~/.config/opencode/opencode.json` — `"bash": "ask"` there makes every command ask; keep only the single
  commands you want to forbid there (`"git push *": "deny"`);
* the variable `OPENCODE_PERMISSION` in the environment halugraph was started from: it replaces the
  project's whole command list. Remove it.

Your top-level `permission` rules (outside `agent`) come **before** the project's, so the project's win
there — which also means a deny of yours for a command the project allows no longer holds in a halugraph
project; put such a deny under `agent.build.permission`.

## Claude Code lists a plugin problem

Claude Code's `/plugin` → **Errors** names `frontend-design@claude-plugins-official` or
`example-skills@anthropic-agent-skills`. Compiles work without them.

* **"Isn't installed here":** Claude Code was started outside halugraph's terminal. Start it from halugraph (the
  **Start agent** button), or install the plugin once ([Skills and plugins](agent.md#skills-and-plugins)).
* **Not found:** this Claude Code has no copy of the catalogue yet. It may fetch one in a session in a project you
  trusted; if it does not, run `claude plugin marketplace add anthropics/skills` (or `anthropics/claude-plugins-official`).
* **Renamed or moved:** Anthropic renamed the plugin or moved it. Turn it off for this project (below).
* **Blocked by your organisation:** its settings forbid the catalogue.
* **"Disabled in ~/.claude/settings.json but still loads":** the project turns it on, which beats your own setting.
* **Your copy from claude.ai is "not loaded":** the project's copy is loaded instead; harmless.
* **On halugraph.com, document-skills "✘ failed to load"** with *Path not found: …/skills/xlsx*: your workspace has no
  document skills (their licence allows no copies), so the install brought only a second copy of the example skills.
  `claude plugin uninstall document-skills@anthropic-agent-skills` removes it
  ([Plugins and skills in your workspace](cloud.md#plugins-and-skills-in-your-workspace)).
* **On halugraph.com, "Source path does not exist"** when you install another plugin of the official catalogue: your
  workspace's copy of that catalogue holds only frontend-design (same link).

To hide a plugin in one project: `claude plugin disable <plugin> --scope local`.

## A command was denied

Claude Code reports "Permission to use Bash with command … has been denied" for a global `npm` install, `pip`,
`uv`, a Playwright browser download or another agent run, or says a plugin's file "is in a directory that is
denied". That is the project's `.claude/settings.json` keeping a compile inside halugraph's rules (libraries from
npm into the project, the project's own Playwright); the agent goes on without it. Nothing to fix.

OpenCode refuses the same commands: the command's result reads "The user has specified a rule which prevents you
from using this specific tool call". The project's `opencode.json` has the same rules
([OpenCode's permissions](agent.md#opencodes-permissions)); nothing to fix there either.

## MCP: the agent's direct connection

Claude Code, Codex and OpenCode reach halugraph through its MCP tools — the Agent panel then says
*Connected via MCP* ([what that means](agent.md#connected-via-mcp)). These are the MCP-specific surprises.

### The agent is not connected via MCP

The Agent panel says *Connected via the command-line client*. That is not an error: the agent works the
same way. To get the direct connection back, find the reason:

* **A project from an older halugraph.** Projects made before halugraph had MCP have no `.mcp.json`
  and no `tools/cmd/halugraph-mcp.mjs`, so the agent uses the command-line client. Nothing to do. A project
  made before halugraph supported OpenCode has no `opencode.json`: OpenCode then gets no halugraph tools —
  and none of halugraph's permission rules, so it runs every command without asking. The launcher's card
  says so; run `halugraph init .` in a terminal tab of the project to add the file (it adds only what is
  missing and changes no file), then start OpenCode again.
* **The agent started outside the project folder.** The agents start halugraph's MCP server only when
  they start in the project folder itself — the one with `.hlg`, not a folder inside it. **Start
  agent** always starts them there; in a terminal of your own, `cd` to the project folder first.
* **The agent started before halugraph ran.** Its halugraph tools appear only once halugraph runs, so
  it may have connected through the command-line client for this session. Quit it and start it again.
* **The folder's settings are not in effect.** Check in a terminal in the project folder (**View → New
  terminal**):

  ```
  claude mcp list
  codex mcp list
  opencode mcp list
  ```

  For Claude Code, `halugraph: node tools/cmd/halugraph-mcp.mjs - ✔ Connected` is right (it says
  *Connected* even while halugraph is not running). `⏸ Pending approval` means it has not loaded the
  project's settings: the folder is not trusted yet — start Claude Code in the project folder and answer
  **Yes, I trust this folder**. For Codex, the list must have a `halugraph` row; *No MCP servers
  configured yet* means the folder is not trusted (then Codex cannot reach halugraph at all — see
  [Codex cannot reach halugraph](terminal-and-agents.md#codex-cannot-reach-halugraph)). For OpenCode,
  `halugraph` must be *connected* (also while halugraph is not running); no `halugraph` at all means the
  folder has no `opencode.json` (see above), and a `halugraph` that is not connected in a folder inside the
  project means OpenCode must start in the project folder itself (the relay's path is relative). An OpenCode
  older than the versions halugraph was checked with may not know a setting of `opencode.json` and drop it
  without a word — update it (`opencode upgrade`).
* **You answered *Continue without using this MCP server*** when Claude Code asked about it. Undo that
  choice with `claude mcp reset-project-choices` in the project folder, then start Claude Code again.
* **The agent cannot find `node`.** halugraph's MCP server runs with Node.js; the agent's terminal must
  know `node` (`node --version`). The terminals halugraph opens normally do.

After a fix, quit the agent and press **Start agent** again: the agent looks for its MCP servers when
it starts.

### Claude Code says a call was "moved to the background"

Claude Code moves a tool call to the background when it runs for more than two minutes, or at once
when you type into its terminal while the call runs. halugraph's waits are longer than that, so every
project turns this off in `.claude/settings.json`:

```
"env": {
  "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0"
}
```

If the agent's terminal still shows a halugraph call *moved to the background*, that setting is not in
effect (it was removed, or the folder's settings are not loaded). Nothing is lost: halugraph then keeps
its waits short, and `AGENTS.md` tells the agent to end its turn and handle the result when it arrives
(a message of yours in it is still you). If the agent sits idle afterwards, type *continue* in its
terminal. To fix it for good, put the line back under `"env"` in `.claude/settings.json` and start the
agent again. To talk to the agent while it waits, use the Agent panel rather than its terminal; `Esc` in
its terminal interrupts the wait (then type *continue*).

### Codex says "timed out awaiting tools/call"

Codex gives up on a tool call after `tool_timeout_sec` seconds, and halugraph ends each wait a minute
before the limit it is told (`HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`; at most nine minutes). The project's `.codex/config.toml` sets
both to the same number, in its `[mcp_servers.halugraph]` part:

```
tool_timeout_sec = 600
env = { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC = "600" }
```

If Codex's terminal shows *timed out awaiting tools/call* for a halugraph tool, the two numbers no
longer match (one was changed). Make them equal again, or put both back to 600, and start Codex again.
The agent's instructions tell it to wait again at once, and everything from that next wait on reaches
it. Only with an older Codex (0.160; 0.180 tells halugraph that it gave up), a compile or a message that
arrived in the moment between Codex giving up and its next wait may not have reached the agent: when a
compile stays at *Waiting for agent…*, cancel it and compile again; send a message again.

### OpenCode says "MCP error -32001: Request timed out"

OpenCode gives up on a tool call after the `timeout` of `opencode.json` (milliseconds; every progress
message of halugraph's, every 15 seconds, starts it again), and halugraph ends each wait a minute before
the limit it is told (`HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`; at most nine minutes). The project's
`opencode.json` sets both, in its `mcp` › `halugraph` part:

```
"timeout": 600000,
"environment": { "HALUGRAPH_MCP_TOOL_TIMEOUT_SEC": "600" }
```

If OpenCode's tab shows *MCP error -32001: Request timed out* for a halugraph tool, `timeout` was lowered
(under 15 seconds even the progress cannot keep the call alive). Put it back to `600000` and start
OpenCode again. Nothing is lost: OpenCode cancels the call, and halugraph keeps the event for the next
wait. Without the `environment` line halugraph does not know OpenCode's limit and keeps each wait under
50 seconds — that works too, it only wakes the agent more often.

## The agent says Python is missing

The agent's tool ends with exit code **127** and *no python 3.8 or newer found (tried python3, python
and py -3)*. Install Python 3.8 or newer — on Windows with [python.org's Python install manager](https://www.python.org/downloads/windows/)
(afterwards `py` or `python` must answer in a new terminal; with the classic installer, tick *Add python.exe to
PATH*) — then **restart Claude Code** (it only sees programs installed
before it started) and tell it to continue. `halugraph check` shows whether halugraph finds it now. If Python is installed somewhere unusual, point the tool at
it before you start `claude`: `export HALUGRAPH_PYTHON=/opt/python3.12/bin/python3` (Linux, macOS, Git
Bash), `$env:HALUGRAPH_PYTHON = 'C:\Python312\python.exe'` (PowerShell) or
`set HALUGRAPH_PYTHON=C:\Python312\python.exe` (Command Prompt). The Windows form also works for the
agent's Git Bash.

## "Port busy" or the wrong port

halugraph uses port **4747**. When it is taken (another project, another program), it tries 4748,
4749 … up to 4767 and prints the one it got — always use the URL it prints. Previews use the next
free port after that (the startup line `halugraph: previews on …` says which). To choose yourself:
`halugraph <folder> --port 5000 --preview-port 5001` (an explicit port is not changed: if it is busy,
halugraph stops with an error). `--port 0` picks any free ports.

On Windows a port also counts as busy when another program listens on it for the whole network, and
halugraph skips the ports Windows reserves for itself — see
[Port … is reserved by Windows](#port--is-reserved-by-windows).

## "Already running"

```
halugraph: already running for /home/you/art/my-first-app at http://127.0.0.1:4747/ (pid 12345)
```

Only one halugraph runs per project. Use the running one (the URL is printed, and the browser opens
there), or stop it first: `halugraph stop <folder>` (or `Ctrl+C` in its terminal). `halugraph list`
shows every running server. If the process is gone but the message stays, a stale
`util/instance.json` is cleaned up automatically on the next start.

## The page says "UI not built"

The server runs, but it cannot find the web interface. In the halugraph checkout run `npm run build`
and start halugraph again.

## "git is not installed"

halugraph needs git for saving. Install it (`sudo apt install git`, `brew install git`, on Windows
**Git for Windows** — `winget install Git.Git` or [git-scm.com](https://git-scm.com/)) and start again
from a **new** terminal.

## Save fails

* **A git hook or signing failed** — the error toast shows git's message. Your files *are* written;
  fix the hook (or the signing setup) and save again.
* **"changed on disk"** — the agent or another program changed the same thing as you while you had unsaved
  edits, and nothing was saved. Choose on the notification: **Reload** takes the other version, **Keep mine**
  yours (for a file you deleted: **Keep it** or **Delete anyway**). Then save again. Or save and choose
  **Overwrite**. If the notification is gone, save and choose **Cancel**: it comes back and stays.
* **"Use the text of the Source view?"** — a graph changed in the same places as YAML you typed and had not applied.
  **Use my text** replaces the graph with your text; **Leave it out** goes on without it, and it stays in the Source view.
* **The project folder is ignored by an enclosing repository** — e.g. a dotfiles repo in your home
  folder ignoring everything. Run `git init` in the project folder, then save again.
* **"… another program is holding the file"** — an editor, a sync client or a virus scan kept the file
  open for longer than halugraph waits. Close it and save again; see
  [below](#another-program-is-holding-the-file-antivirus-editors-sync).

## A compile seems stuck

The status bar says *Waiting for agent…* or the progress does not move.

* **Preparing … from …** — halugraph is copying the previous app into the new compile first. That
  usually takes a moment; an app with many libraries (a big `node_modules`) takes longer on disks
  without copy-on-write. You can cancel it like any compile.
* **Waiting for agent…** — no agent picked it up. Is one connected (see above)? Is it busy with an
  earlier event? The Agent panel shows its status and how many events are queued.
* **A question is waiting** — the status bar shows "1 question"? The agent may be waiting for your
  answer. Click it. In the [simple view](editor.md#simple-view) the question is at the end of the conversation.
* **Where are the panels and the menus?** — a new project opens as one chat. Click **Full editor** at the top right; halugraph
  remembers it for the project.
* **The agent compiled without being asked** — in the [simple view](editor.md#simple-view), while no graph is shown, saying what to make
  or change asks for a build too. Say "do not build yet", or show the **Graph**: then it builds only when you ask.
* **The agent "has been quiet for a while"** (simple view) — it may be asking for a permission in its terminal. Click
  **Open its terminal** and look.
* **"Nothing heard from the agent for a while"** (simple view) — the agent does not run in a terminal of halugraph. If you started it in
  your own, look there: it may be asking for a permission. Otherwise press **Start it again**.
* **"No AI has answered your last message"** — halugraph was stopped before an AI took it. Press **Send again**.
* **The first compile** installs the build tools with npm and takes longer (and needs the internet).
* **Really stuck** — **Run → Cancel compile**, then compile again. If the agent's session died,
  restart it; the compile stays queued until an agent takes it.

A compile that was running (or being prepared) when halugraph stopped is marked *failed —
interrupted (server restarted)*; just compile again.

## The agent says it cannot start a compile

The agent requests a compile only while it answers a message you typed that asks for one
([Asking the agent to compile](agent.md#asking-the-agent-to-compile)). It tells you why it did not; press `F5`, or:

* **You asked in an earlier message, or only for a change.** Ask again in a message: "…and compile".
* **The message came from Ask agent to fix** in the Problems panel, **or from an empty Ask the agent box** (a
  review). These never compile: press `F5` when the agent is done.
* **It was working on a compile.** A compile never starts another one: press `F5` once that one is done.
* **The graph has no App node** — a subgraph, for example. Name a graph that has one, or leave the name out: the
  agent then compiles the main graph.
* **A project from an older halugraph.** Its command-line tool has no command for it. An agent connected through
  MCP can request compiles in such a project too
  ([The agent is not connected via MCP](#the-agent-is-not-connected-via-mcp)); otherwise press `F5`.
* **On halugraph.com**, while your disk is full (or halugraph.com is low on disk space), the agent's compiles are
  refused like yours, with the same message ([Limits and usage](cloud.md#limits-and-usage)).

## The agent compiled although you did not ask

Press **Cancel compile** on the toast that announced it (or cancel it in the Compiles panel), and tell the agent in
your next message. It should compile only when a message you typed asks for a compile or a build of the app (not
"build me a node") — halugraph checks that it is answering a message you typed, not what the message says, so a
misreading ("try a darker blue") is possible. If you would rather it never compiled, add a line to `AGENTS.md` — *Never request compiles
(`compile request`, `compile_request`); I press F5 myself.* — and tell a running agent to re-read it
([Changing how the agent works](agent.md#changing-how-the-agent-works)).

## The disk is filling up

Every compile keeps its own copy of the app, including the libraries it installed (`node_modules`), so
many compiles of a big app take a lot of space. Open the **Compiles** panel and use **Delete old
compiles…** (keeps the newest 5 successful builds; you can change the number) or the bin on a single
row. The build the Preview shows as *latest* and compiles still in progress are never deleted. See
[Deleting old compiles](compiling-and-preview.md#deleting-old-compiles).

If a compile's *Preparing* step fails (for example because the disk is full), the Problems panel shows
a `seed-copy-failed` warning; the compile goes on and the agent builds the app from scratch.

## The compile failed

Read the error notification (the agent's summary) and the **Problems** panel. Common causes:

* the build tools could not be installed — check the internet connection and compile again;
* the graph contradicts itself in a way the agent could not resolve — fix the reported nodes;
* a library could not be installed — ask the agent for an alternative.

`agents/compiles/<id>/build.log` has the build output, `plan.md` the agent's reading of your graph.

## The preview is blank

* **No successful compile yet** — the Preview explains how to make one. Press `F5`.
* **The app is empty** — is anything wired into the App node's `content`? Only what is wired there
  becomes the page (the Problems panel warns about an App without wires).
* **An error in the app** — generated apps show runtime errors as a red banner in the page. Open the
  preview in a new tab and look at the browser console (F12), then tell the agent what it says, or ask
  it to fix it.
* **Old version** — the Preview reloads after every successful compile; click reload in its URL bar,
  or pick **Latest build** in the build selector.

## A preview does not open (halugraph.com)

On halugraph.com a preview opens only in a browser where you are signed in as the project's owner
([Previews are private](cloud.md#previews-are-private)). halugraph opens it for you with that sign-in —
when it cannot, one of these pages says so.

### "This preview could not be opened"

halugraph tried to open the preview for you and could not.

* **Safari, with previews on a separate site** (`<id>.halugraph-preview.com` and the like): in the
  **Preview** panel Safari keeps no cookie for a frame from another site. Use **Open in a new tab** on
  that page; the tab works. Previews that share the site's own domain (`<id>.halugraph.com`) work in the
  panel too.
* **The browser keeps no cookies for the preview's address** — cookies blocked for that site, or a
  private window that blocks them. Allow cookies for the preview addresses, or use **Open in a new tab**.
* **An old step** — Back, a bookmark or the history brought you to a step of opening the preview that
  was already used or has expired (each lasts a minute), or halugraph.com restarted meanwhile.
  **Try again** opens the preview afresh.
* **Right after the preview was opened** — when the same preview needs opening again within half a
  minute (you signed out and in again, say), halugraph stops at this page instead of going round in
  circles. Wait 30 seconds, then **Try again**.

### "Open this preview from halugraph"

The preview's address was opened by something that is not a signed-in browser: a script, `curl`, a
link preview in a chat app, an agent — or a very old browser.

* **In a browser**, choose **Open this preview**: you sign in if needed and land on the build.
* **The agent** cannot open your preview address: it is not signed in to halugraph. Inside the workspace
  it uses the project's local preview address, `http://127.0.0.1:<port>/preview/`
  (`hosted.localPreviewBaseUrl`), which halugraph names with every compile. An agent that keeps trying
  your address was started before halugraph.com was updated: restart the workspace (**File → Restart
  workspace…**).

### "There is no such preview."

* The address is mistyped, or the link was **rotated** (**Rotate link…** on the dashboard): the Preview
  panel and the dashboard show the current one. In the Preview panel *This preview’s address changed —
  reload the page* means the same — reload.
* You are signed in as **someone else**: a preview opens only for its owner. Sign in as the owner (on a
  shared computer, **Sign out** first).

### More about previews on halugraph.com

* *Too many preview sign-ins — wait a minute, then reload* (the Preview panel): opening previews
  more than 30 times a minute is refused for a minute.
* **A running app stops loading after a long break**: an app that made no request for 12 hours is
  refused at its next one. Reload it — while you are signed in it opens again by itself.
* *This preview is asleep*: the project is not running. Open it in halugraph to wake it.

## A download or an upload fails (halugraph.com)

[Download .zip](cloud.md#download-zip) and [New project from a .zip](cloud.md#new-project-from-a-zip) say in
their dialog why they stopped.

**Download .zip…**

* **"Too large: a download holds at most 200 000 files and 2 GB."** — uncheck **Include history (.git)** when the
  dialog adds *Without history it fits.*; otherwise move big generated files out of the project (into folders
  git ignores) or push it to GitHub instead.
* **"Another download is still running."** — two downloads at a time; wait for one to finish.
* **"Too many downloads — try again in <n> minutes."** — 20 downloads an hour.
* **"Your downloads for today are used up (<limit> GB a day) — try again in <n> hours."** — the day's amount is
  counted as the bytes arrive, so a download that was cut costs only what it sent.
* **"Your workspace is starting — try again in a moment."**, **"Counting the files took too long — try again."**
  — try again; a stopped workspace starts by itself.
* **The browser says the download failed.** The download stopped on the way: the day's amount ran out while it
  ran, it moved too slowly (less than 32 MB in 10 minutes), it ran longer than 6 hours, or the project was
  renamed or moved to the trash meanwhile. A cut download is never a valid `.zip`: start it again. On a slow
  connection, download without history.

**Upload a .zip**

* **"This file is <n> MB; an upload can be at most 95 MB."** — leave out `node_modules`, builds and other
  generated folders (**Download .zip…** does), or push the project to GitHub and use **New project from GitHub**.
* **"Choose a .zip file."** — only `.zip` files can be uploaded (not `.tar.gz`, `.7z` or `.rar`).
* **"The upload broke off — check your connection and try again."**, **"the upload broke off (or ended before the
  size the dashboard announced)"** or **"the .zip did not arrive"** — keep the page open until the dialog says
  *Unpacking and checking …*: leaving it, or a connection that drops, ends the upload. An upload must finish
  within 15 minutes.
* **"the .zip holds no halugraph project …"** — a halugraph project has a `.hlg` file at its top (or in the one
  folder at the top of the `.zip`).
* **"the history in the .zip cannot be used …"** or **"… is larger than halugraph accepts"** — remove the `.git`
  folder from the `.zip` to import the files without their history, or push the repository to GitHub and use
  **New project from GitHub**.
* **"the .zip is damaged …"**, **"… is password-protected"**, **"… compressed in a way halugraph does not
  read"** — make the `.zip` again with **Download .zip…** or your system's *Compress*, without a password.
* **"the .zip has a symbolic link halugraph does not unpack …"** — links in a project must point to files inside
  it.
* **"your workspace runs an older halugraph that cannot unpack a .zip"** — **Restart workspace** on the
  dashboard, then try again.
* **"another new project from a template or a .zip is still being made"** — one at a time; wait for it.
* **Names with odd letters after the upload** — the `.zip` was made by a tool that does not store names as
  UTF-8 (the dialog warned about the old DOS code page): make it with 7-Zip or **Download .zip…** instead.

## No sound

* Browsers only allow sound after you **click** or press a key on the page. Apps with sound show a
  *click to start* overlay — click it.
* Is something wired into an `audio/dac`? Without a dac nothing is audible.
* Check the volume: the dac's `volume`, your system, the browser tab (not muted?).
* In the Preview panel, click into the app first; some browsers treat the embedded frame separately.

## Camera, microphone or MIDI do not work

* The browser asks for permission the first time — check the address bar for a blocked-permission
  icon and allow it.
* The preview runs on `127.0.0.1` / `localhost`, which browsers treat as secure, so these features
  are available. Opening the preview from another device over the network (an `http://192.168…`
  address) is *not* secure for the browser and blocks camera, microphone and MIDI.
* Web MIDI works in Chrome, Edge and Opera (and Firefox with a permission prompt); Safari does not
  support it.
* Another app (a video call) may be using the camera or microphone.

## Attachments

* **A dropped file does nothing** — drop it on a node, on empty canvas or on the Inspector's
  Attachments section; elsewhere halugraph only says *Drop files on a node or on the canvas*.
* **"… is larger than the attachment limit"** — 50 MB per file by default; start halugraph with
  `--max-attachment-mb 200` for bigger ones, or make the file smaller.
* **A missing file** (*… is missing from assets/*) — click **Open** on the problem, then **Replace
  file…**. After cloning a project that uses Git LFS, run `git lfs pull`.
* **The PDF preview is blank** — use **Open in new tab** or **Download** right above it.
* **A sound has no ▶ or does not play** — MIDI files cannot be played in a browser; convert other
  formats to WAV or MP3.
* **Record audio / Take photo fails** — allow the microphone or camera in the address bar and open
  halugraph on `localhost` / `127.0.0.1`.
* **The project grows** — every version of an attached file stays in git; see
  [Size, git and Git LFS](attachments.md#size-git-and-git-lfs) and
  [Cleaning up unused files](attachments.md#cleaning-up-unused-files).

More in [Attachments › Troubleshooting](attachments.md#troubleshooting).

## The terminal is not available

The terminal tab says *The terminal is not available*, with the reason; the agent card then offers only
the manual instructions. The usual reasons — halugraph started with `--no-terminal` or with `--host` —
and what to do are in
[Terminal and agent launcher › When something does not work](terminal-and-agents.md#the-terminal-is-not-available).

## Shortcuts do nothing

* `Ctrl+N` opens a browser window in Chrome/Edge — use **File → New graph**.
* In Firefox `Ctrl+Shift+P` may open a private window — use `F1` for the command palette.
* While you type in a text field only save, compile and the palette work — click on the canvas
  first to use canvas keys like `Delete` or `Ctrl+D`.
* While a **terminal** has the keyboard, every key goes to the terminal (`Ctrl+S` and `F5` too) —
  press `` Ctrl+` `` to leave it ([more](terminal-and-agents.md#keys)).
* See [Keyboard and mouse](keyboard-and-mouse.md) for every shortcut.

## Files changed on disk but the editor does not update

halugraph watches `graphs/`, `nodes/`, `assets/` and `.hlg`. On network drives and in virtual machines
(WSL's `/mnt/c`, shared folders) file events do not arrive, so halugraph polls those folders instead.
It detects this by itself on Linux, and on Windows for network shares, mapped network drives and WSL
folders (`\\wsl$\…`, `\\wsl.localhost\…`); the startup output then says *watching files by
polling*. Force it with `halugraph <folder> --poll` (or `HALUGRAPH_POLL=1`), switch it off with
`--no-poll`. Reloading the page always shows the files as they are on disk (unsaved edits are lost
then).

## A name can't be changed to the same name in other letters

Renaming `Main` to `main` (or creating `Synth/pad` next to `synth/voice`) is refused: on macOS and
Windows both spellings are the same file or folder, so the save could lose it. Rename in two steps —
`Main` → `main-tmp`, save, then `main-tmp` → `main` and save again.

## I lost my changes

* **Unsaved edits** are kept in the browser tab only: closing or reloading it discards them (the
  browser asks first when something is unsaved).
* **Saved changes** are never lost: every save is a git commit — see
  [Git and history](git-and-history.md#going-back-in-time-with-git).

## Installing, updating and uninstalling

halugraph from halugraph.com's packages ([Download](getting-started.md#download)): the Windows installer, and the
one-liner `curl -fsSL https://halugraph.com/install.sh | sh` for Linux and macOS (a preview on macOS). `halugraph check`
prints what halugraph needs on this computer, what it found and where to get what is missing:

```
halugraph 0.2.0-1a4dd61 — installed in /home/you/.local/share/halugraph (updates automatic)
  ok       Node.js 22 or newer      22.20.0
  ok       Git                      2.44.0
  MISSING  Python 3.8 or newer      the agent's command-line tool for halugraph — https://www.python.org/downloads/
  ok       an AI agent              Claude Code 2.1.76
halugraph installs none of these. Install what is missing, then start halugraph again.
```

The Welcome page shows the same as a **Missing on this computer** card, with **Check again**.

### The browser says the file isn't commonly downloaded

halugraph's packages are not code-signed, and every release is a new file, so browsers do not know it yet.
**Edge** and **Chrome** say the installer *isn't commonly downloaded*: open the download's **…** menu, choose
**Keep**, then **Keep anyway**. **Firefox** has a similar check. Download only from
`https://halugraph.com/_/download` (or the page's **Download for Windows** button). Updates of an installed
halugraph never meet this warning: halugraph downloads them itself, and they are signed ([Updates](#updates)).

### Windows protected your PC

When you open the installer, SmartScreen says *Windows protected your PC*: it judges a program by how many people ran
the very same file, so every new halugraph release starts unknown. Choose **More info**, check that the file name is
`halugraph-<version>-windows-setup.exe`, then **Run anyway**. halugraph's own updates are not stopped by SmartScreen.

### Smart App Control blocked halugraph

Windows 11's **Smart App Control** blocks every program that is not code-signed — halugraph's installer and its
`halugraph.exe` too — and has no exception for one program. On such a computer, use halugraph
[from a checkout](getting-started.md#from-a-checkout) instead: it runs with Node.js, which is signed.

### The folder window does not appear

Double-clicking the icon opens a folder window (the folder picker); when it seems to do nothing:

* **It opened behind another window.** On Windows it may show only as a flashing taskbar button; on Linux (GNOME on
  Wayland) it may open behind the window you were using. Look in the taskbar or the overview.
* **Linux:** halugraph uses `zenity` (GNOME and most desktops) or `kdialog` (KDE). Without either — or without a
  display, as in WSL without WSLg — it opens a **start page** in your browser instead: the same choice as a web page
  (the folders, **Up**, **New folder…**, your recent projects, **Open**). That page works once and only on this
  computer; double-click the icon again for a new one. Install `zenity` to get the window.
* **From a terminal**, `halugraph` without a folder opens the same window; where none can open it says
  `halugraph: no project here …` ([halugraph asks for a folder](#halugraph-asks-for-a-folder)).

### halugraph does not start from the icon

* **No Node.js:** halugraph shows *halugraph needs Node.js 22 or newer to run. Install it from nodejs.org, then open
  halugraph again.* with an **Open nodejs.org** button. On Linux and macOS halugraph looks for Node.js on the PATH
  and in the usual places (Homebrew, nvm, Volta, fnm, asdf, `~/.local/bin`). Installed Node.js somewhere else? Run the
  one-liner again: it repairs the install and remembers the Node.js it finds.
* **What it did:** every start from the icon writes to a log, one file per day, kept 14 days:
  `~/.halugraph/desktop/logs/desktop-<yyyymmdd>.log` (Windows: `%USERPROFILE%\.halugraph\desktop\logs`). A project
  that could not start also says so in a window, ending with the log's name.
* **What is missing:** run `halugraph check` in a terminal.
* **GNOME's desktop icon** may need **Allow Launching** (right-click it) once.
* *halugraph is damaged — install it again from https://halugraph.com/_/download*: run the installer or the one-liner
  again; it repairs the install and keeps your settings.

### halugraph asks for a folder

`halugraph` without a folder starts the project the current folder is in (the folder itself or one above it). It
never looks above the current folder into one other people can write to — `/tmp`, `C:\Users\Public`, and on
Windows any folder outside your home folder — so a project somebody left there is never picked up by accident; give
such a project's folder by name (`halugraph <folder>`). Anywhere else it asks for a folder — it never makes the current folder a project by itself, because that would
commit every file in it with git. Where no folder window can open, it says:

```
halugraph: no project here — start one with: halugraph <folder>   (halugraph . makes this folder a project)
```

`halugraph .` makes the current folder a project on purpose. `halugraph stop` without a folder stops the project the
current folder is in; outside one it says:

```
halugraph: no project here — stop one with: halugraph stop <folder>, or every running one with: halugraph stop --all
```

### halugraph stopped by itself

A project started **from the icon** stops after **30 minutes without use**: no browser tab open on it, no terminal
still running in it (a terminal keeps running when you close the browser tab — a dev server or an agent in it keeps
the project going), no agent activity, no compile. Its log says
`halugraph: stopped after 30 minutes without use (no browser tab, terminal, agent or compile)`. Open it again from the
icon (that also starts an update that was waiting). A project started from a terminal keeps running until you stop it.

When you stop a project yourself with **File → Stop halugraph…**, the status bar says
*halugraph stopped. Open it again from the halugraph icon, or run: halugraph /home/you/art/my-first-app* instead of
reconnecting.

### Updates

> Installed copies update themselves: when halugraph starts it asks halugraph.com at most once a day whether a newer release is out, and installs it next to the running one; it takes effect the next time halugraph starts. Updates are signed; turn them off with halugraph update --off.

* A running project keeps its version. When a new one is ready, the editor says
  *halugraph 0.2.1-9c0ffee is ready. It starts when this project starts again (File → Stop halugraph, then open it
  again).* The Welcome page's footer shows the version and whether updates are automatic.
* `halugraph update` checks now and says what it did: `halugraph: up to date (0.2.0-1a4dd61)`, or
  `halugraph: installed 0.2.1-9c0ffee — it starts the next time a project starts`, or why it failed. While another
  check runs it says `halugraph: an update is already running`.
* `halugraph update --off` turns the daily check off (`halugraph: automatic updates are off — run halugraph update to
  check by hand`); `halugraph update --on` turns it on again (`halugraph: automatic updates are on`). The variable
  `HALUGRAPH_NO_UPDATE=1` also stops the daily check.
* **What the check sends:** at most once a day, halugraph asks halugraph.com for its list of the newest release and
  that list's signature; halugraph.com sees your address and the version you run, nothing else.
* **Signed:** an update is installed only when it is signed with halugraph's release key, and only when it is newer
  than what you have. If halugraph.com goes back to an older release, that does not move you back: you keep yours
  until a newer one comes out.
* Behind a proxy the check cannot reach halugraph.com; install the new release with the installer or the one-liner.
* halugraph from a checkout, a wip build or `npm link` never updates itself:
  `halugraph: this halugraph was not installed with the installer — it does not update itself. Update it the way you
  got it (a checkout: git pull, then npm run build), or install halugraph from https://halugraph.com/_/download.`

### Uninstall

* Windows: Settings → Apps → Installed apps → halugraph → Uninstall, or halugraph uninstall
* macOS and Linux: halugraph uninstall
* Your projects stay where they are.

The Windows uninstaller asks *Remove halugraph from this computer? Your projects stay where they are.*; on Linux and
macOS `halugraph uninstall` asks in the terminal
`Remove halugraph (/home/you/.local/share/halugraph, the command, the app entry)? Your projects stay where they are. [y/N]`
— `halugraph uninstall --yes` does not ask. Running projects of this install are stopped first; projects of another
halugraph keep running. On Windows `halugraph uninstall --yes` returns at once and says
*halugraph is being removed in the background; Settings → Apps → Installed apps shows when it is gone.*: the
uninstaller goes on by itself and shows nothing more.

It removes only what the installer made: halugraph's own files, the command, the Start menu and desktop icons, the
app-menu entry, halugraph's entries in the PATH and in Settings → Apps, and the desktop logs. It never deletes a
project. A project you saved inside halugraph's own folder is kept, and the uninstaller names it
(`kept <path>: it holds a halugraph project`). It ends with:

```
Not removed (halugraph cannot): a taskbar or Dock item you pinned, GNOME's trust mark for the desktop icon.
Your projects were not touched.
```

* In a **terminal tab of halugraph** on Windows it refuses — stopping halugraph would close that very terminal:
  *halugraph cannot remove itself from its own terminal: stopping halugraph closes this terminal. Use Settings →
  Apps → Installed apps → halugraph → Uninstall, or run halugraph uninstall in a terminal outside halugraph.* On Linux
  and macOS it goes on in the background and that terminal closes when halugraph stops.
* A file still in use on Windows (a project that could not be stopped) stays until you sign in again; the last page
  says so.
* halugraph from a checkout has nothing to uninstall: *halugraph: this halugraph was not installed with the installer —
  there is nothing to uninstall. Delete its folder yourself when you no longer need it.*

### What the checks protect

> The checksums catch a damaged or truncated download. They come from the same server as the files, so they cannot show that a file is genuine. Updates of an installed copy are signed with halugraph's release key. There is no check of a download outside halugraph.com yet.

* **HTTPS** protects a download on its way to you, nothing more.
* **The first install trusts halugraph.com:** whoever controls halugraph.com at that moment decides what you install.
  The SHA-256 values on `/_/download` and in `install.sh` catch a damaged download, not a forged one.
* **Updates are signed** with halugraph's release key, which halugraph.com does not hold: taking over halugraph.com
  cannot make an installed halugraph run code that was never signed, nor move it to an older release. It could only
  keep updates from arriving.

### Check a download yourself

There is no check of a download outside halugraph.com yet: halugraph's repository is not public, so there is no
second place to compare a download or halugraph's release key with. What you can check is that the download is
complete — compare its SHA-256 with the one `/_/download` lists:

| system | command |
|---|---|
| Windows (PowerShell) | `Get-FileHash .\halugraph-<version>-windows-setup.exe` |
| Linux | `sha256sum halugraph-<version>-linux.tar.gz` |
| macOS | `shasum -a 256 halugraph-<version>-macos.tar.gz` |

`install.sh` does this itself for the archive it downloads.

## Windows

halugraph runs natively on Windows 10 and 11; [Getting started › Windows](getting-started.md#windows)
covers the installs and the shells. These are the Windows-only surprises.

### "running scripts is disabled on this system"

PowerShell says this when you type `npm`, `claude`, `opencode` or `halugraph`: Node.js and the programs
installed with npm come with a small PowerShell script, PowerShell prefers it, and on many computers (Windows'
default setting) PowerShell refuses to run scripts. Type `npm.cmd` / `claude.cmd` / `opencode.cmd` /
`halugraph.cmd` instead (same program, no script), or use Command Prompt —
pick **cmd** in the Agent panel's connect card. (Allowing scripts for your user,
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, also works, if you are comfortable changing
that setting.)

### `python3` opens the Microsoft Store

That is a Windows shortcut (an *app execution alias*), not Python. halugraph's agent tool notices and
uses `python` or `py -3` instead, so you only need a real Python: install it from
[python.org](https://www.python.org/downloads/windows/) and tick *Add python.exe to PATH*. To make
`python3` stop opening the Store, switch its aliases off in **Settings → Apps → Advanced app settings →
App execution aliases** (*python.exe* and *python3.exe*, the ones for *App Installer*).

### `bash` starts Linux (WSL) instead of Git Bash

On a computer with WSL, typing `bash` in PowerShell or Command Prompt starts **WSL's** Linux shell (its
folders look like `/mnt/c/Users/you`, and it has its own Node and Python). That is a different computer
as far as halugraph is concerned. Open **Git Bash** from the Start menu (or its profile in Windows
Terminal) instead; `uname -s` prints `MINGW64_NT-…` there and `Linux` in WSL. Claude Code picks Git
Bash by itself. Running everything in WSL works too — then run halugraph *and* Claude Code there.

### The agent runs its commands in PowerShell

Claude Code on Windows runs commands in Git Bash (its *Bash tool*); some versions also have a
*PowerShell tool*. halugraph's procedures are shell commands (`cp`, `diff`, `grep`) that fail in
PowerShell, so `AGENTS.md` tells the agent to use the Bash tool. If its terminal shows these commands
failing in PowerShell, tell it: *"Use your Bash tool for AGENTS.md and process/."* If it has no Bash
tool, install **Git for Windows**, then restart Claude Code; if it still cannot find Git Bash, set
`CLAUDE_CODE_GIT_BASH_PATH` to `C:\Program Files\Git\bin\bash.exe` before starting it.

### OpenCode runs its commands in PowerShell or WSL

The project's `opencode.json` tells OpenCode to run its commands in bash, which on Windows means Git Bash.
OpenCode looks for it next to `git.exe`; where that is not Git for Windows' own folder (git installed with
Scoop, say) or `git` is not on the PATH, it takes the first `bash` on the PATH — WSL's Linux shell — or else
PowerShell. halugraph's own terminals (and **Start agent**) tell OpenCode where Git Bash is, so this happens
only in a terminal of your own. There, set the variable `OPENCODE_GIT_BASH_PATH` to your Git Bash's
`bin\bash.exe` — usually `C:\Program Files\Git\bin\bash.exe` — before you start OpenCode. In PowerShell:

```powershell
$env:OPENCODE_GIT_BASH_PATH = 'C:\Program Files\Git\bin\bash.exe'
```

In Command Prompt:

```
set "OPENCODE_GIT_BASH_PATH=C:\Program Files\Git\bin\bash.exe"
```

Check by asking OpenCode to run `uname -s`: Git Bash answers `MINGW64_NT-…`, WSL `Linux`, and PowerShell says it
does not know `uname`.

### Another program is holding the file (antivirus, editors, sync)

Virus scanners (Windows Security too), the search indexer and sync clients open new files for a moment.
halugraph retries for about three seconds; if the file is still held, the save fails with
*cannot write graphs/main.yml: another program is holding the file (EBUSY)* and the hint to close it.
Your edits stay in the editor: close the program that has the file open (an editor, OneDrive or
Dropbox, a running scan) and save again. The same goes for **Delete old compiles**: a compile folder
that a terminal (or another program) is working in cannot be deleted until you close it.

Compiles install thousands of small library files; a virus scan checking each of them makes the first
compile of a project slow. That is normal. Excluding a folder from scanning (Windows Security → Virus
& threat protection → Manage settings → Exclusions) makes it faster — only do that for folders you
trust.

### Projects in a OneDrive folder

Keep projects **outside** OneDrive (and Dropbox, Google Drive): `C:\Users\you\art\…` rather than the
synced `Documents` or `Desktop`. A sync client holds files while it uploads them (saves fail as above),
uploads every compile's libraries (tens of thousands of files), can turn files into online-only
placeholders, and on a sync conflict adds copies like `main-DESKTOP-4F2.yml` that show up as new
graphs. Worst of all, syncing a git repository between two computers can damage it. Share projects
with git instead ([Git and history](git-and-history.md#sharing-a-project)). To move one, stop halugraph,
move the folder, and start halugraph on the new place.

### Long paths: "Filename too long"

Windows limits paths to 260 characters unless long paths are switched on. halugraph and git handle
longer paths themselves, but a compile's library folders are deep, and some programs (Explorer, zip
tools, older editors) fail there with *Filename too long* or `ENAMETOOLONG`. Keep the project folder
short — `C:\Users\you\art\synth` rather than a folder five levels deep — or switch long paths on
(PowerShell *as administrator*, then restart):

```powershell
New-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -Name LongPathsEnabled -Value 1 -PropertyType DWORD -Force
```

### A firewall or SmartScreen prompt

* **Windows Defender Firewall** normally asks *whether Node.js may communicate on networks* only when
  a program listens beyond this computer. halugraph listens on `127.0.0.1` unless you start it with
  `--host 0.0.0.0` (to open previews on your phone); then allow **private** networks only.
* **SmartScreen** (*Windows protected your PC*) warns about programs downloaded from the internet that
  it does not know. halugraph's own installer is one of them: it is not code-signed — what to click is in
  [Windows protected your PC](#windows-protected-your-pc). halugraph from a checkout is not an `.exe` — it runs
  with Node — so there you only meet SmartScreen when installing Node.js, Git or Python. Their official
  installers are signed; if SmartScreen warns about one, download it again from the official site.

### "Port … is reserved by Windows"

Hyper-V, WSL and Docker reserve blocks of ports that no program may use. halugraph skips them when it
looks for a free port, but a port you give yourself fails with
*port 4747 is reserved by Windows (an excluded port range, e.g. for Hyper-V, WSL or Docker)*. See the
reserved ranges with `netsh interface ipv4 show excludedportrange protocol=tcp` and pick a port
outside them: `halugraph <folder> --port 5555`. halugraph also treats a port as busy when another
program already listens on it for the whole network, so it never takes that program's traffic.

### Names Windows refuses

Windows cannot store files named after its old devices: `con`, `prn`, `aux`, `nul`, `com0`–`com9` and
`lpt0`–`lpt9`, in any letter case and also with an extension (`aux.v2`), nor a name that ends with a
dot. halugraph refuses them for new graphs and node types **on every computer**, so a project made on
Linux or macOS always opens on Windows. The app says, for example:

> “con” is a reserved device name on Windows — pick another name, so the project also opens there.

A project from an older halugraph may already contain such a name; it still works on Linux and macOS,
but git on Windows cannot check it out. Rename it there before you move the project to Windows.

### "Terminate batch job (Y/N)?"

After `Ctrl+C` in Command Prompt (halugraph started through `halugraph.cmd` or `bin\halugraph.cmd`, or
`tools\cmd\halugraph-client.cmd` run by hand), cmd asks this. The program has already stopped;
answer `Y` or `N`, it makes no difference.
