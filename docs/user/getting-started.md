# Getting started

This page takes you from nothing to a running app: install halugraph, start a project, connect the
AI agent, patch a first graph, save, compile and try the result.

## What you need

| | why | check with | get it |
|---|---|---|---|
| **Node.js 22** or newer | runs halugraph, builds your apps and runs the agent's MCP connection to halugraph | `node --version` | [nodejs.org](https://nodejs.org/en/download) — on Linux your distribution's package may be older than 22: use nodejs.org's packages or a version manager |
| **git** | every save is a git commit | `git --version` | [git-scm.com](https://git-scm.com/downloads); Windows: [Git for Windows](https://git-scm.com/downloads/win); macOS: Apple's Command Line Tools (`xcode-select --install`) are enough |
| **Python 3.8** or newer | the agent's command-line tool for halugraph is a small Python program — the way in when MCP is not available, and one step of every compile that updates an earlier app | `python3 --version` (Windows: `python --version`) | [python.org](https://www.python.org/downloads/); Windows: [python.org's Python install manager](https://www.python.org/downloads/windows/); macOS: the Command Line Tools' `python3` is enough |
| **Claude Code**, **Codex** or **OpenCode** | the AI agent that compiles your graphs (halugraph shows how to install it) | `claude --version`, `codex --version` or `opencode --version` | [Claude Code](https://code.claude.com/docs/en/setup), [Codex](https://developers.openai.com/codex/cli), [OpenCode](https://opencode.ai/docs/) |
| a modern browser | Chrome or Edge recommended (Web MIDI, camera, microphone); Firefox and Safari work for most apps | | |

halugraph installs none of these for you: its installer, `halugraph check` and the **Missing on this computer**
card on the Welcome page tell you what is missing and link these official pages.

halugraph runs on **Linux, macOS and Windows 10 / 11**. On Windows you also need **Git for Windows**
(it brings Git Bash, the shell Claude Code and OpenCode run their commands in and halugraph's terminals use) — see [Windows](#windows) below for
the installs and the three Windows shells. The first compile of a project downloads the build tools
(Vite) with npm, so you need an internet connection once.

## Install halugraph

### Download

[halugraph.com](https://halugraph.com/_/download) has a small package for each system (about 2–4 MB). It installs
halugraph for your user only — no administrator rights — and nothing else:

> It needs Node.js 22 or newer, Git and Python 3.8 or newer, and an AI agent — Claude Code, Codex or OpenCode. The installer checks them and links each one; it installs none of them.

* **Windows 10 / 11:** **Download for Windows** on `https://halugraph.com/_/download` gives you
  `halugraph-<version>-windows-setup.exe`. Your browser and Windows warn about it the first time — it is not
  code-signed ([what to click](troubleshooting.md#the-browser-says-the-file-isnt-commonly-downloaded)). The installer
  shows what halugraph needs, with a **Get …** link for anything missing and **Check again**; then it installs into
  `%LOCALAPPDATA%\Programs\halugraph` with a Start menu entry, a desktop icon (untick *Put halugraph on the desktop*
  if you don't want one), the `halugraph` command for new terminals, and an entry in *Settings → Apps → Installed apps*.
  Its last page offers *Open halugraph now*. More in [Windows](#windows) below.
* **Linux and macOS:** run this in a terminal, as your own user (not with `sudo`):

  ```bash
  curl -fsSL https://halugraph.com/install.sh | sh
  ```

  It installs halugraph into `~/.local/share/halugraph` (macOS: `~/Library/Application Support/halugraph`), the
  `halugraph` command into `~/.local/bin`, an app-menu entry and a desktop icon (macOS: `~/Applications/halugraph.app`,
  which Spotlight finds), and then prints what halugraph needs on this computer. When `~/.local/bin` is not on your
  PATH yet, it prints the one line that adds it for your shell. Options go after `sh -s --`, for example
  `curl -fsSL https://halugraph.com/install.sh | sh -s -- --no-desktop-icon`.
* **macOS** is a preview: the script says *macOS support is a preview: it has not been tested on a Mac yet*.

An installed halugraph **updates itself**: when it starts it asks halugraph.com at most once a day for a newer release
and installs it next to the running one; `halugraph update --off` turns that off
([Updates](troubleshooting.md#updates)). `halugraph check` lists what halugraph needs and what is missing, and
`halugraph uninstall` removes it again — your projects stay where they are ([Uninstall](troubleshooting.md#uninstall)).

### From a checkout

From a checkout of the halugraph repository:

```bash
npm install
npm run build
npm link            # optional: makes the `halugraph` command available everywhere
```

Without `npm link`, run it as `node /path/to/halugraph/bin/halugraph.js` instead of `halugraph`
(on Windows also `C:\path\to\halugraph\bin\halugraph.cmd` from Command Prompt or PowerShell).
Work-in-progress builds (`wip/<timestamp>/halugraph/`) need no install at all:
`node wip/<timestamp>/halugraph/bin/halugraph.js <folder>`. A checkout never updates itself (`git pull`, then
`npm run build`).

## Start a project

### From the icon

Installed from halugraph.com, double-click the **halugraph** icon (Windows: the Start menu or the desktop; Linux: the
app menu or the desktop; macOS: `halugraph` in Spotlight or `~/Applications`). A folder window opens, titled
*Choose a halugraph project, or an empty folder for a new one*:

* choose a **project** (or a folder inside one) to open it;
* choose an **empty folder** — or make a new one in the window — to start a new project there;
* choose a folder that already holds files, and halugraph asks *Make this folder a halugraph project?*: it would add
  its project files and commit everything in the folder with git. **Make it a project** goes on, **Choose another
  folder** brings the folder window back;
* your home folder itself, and Desktop, Documents or Downloads themselves, are refused (*halugraph does not use your
  home folder as a project. Choose or create a folder inside it.*) — a folder inside them is fine.

Then halugraph starts the project and opens it in your browser. Double-click again for another project: each one runs
on its own and gets its own browser tab; a project that already runs just gets its tab again. There is no window to
close: **File → Stop halugraph…** stops a project, and a project started from the icon stops by itself after 30
minutes without a browser tab, terminal, agent or compile ([more](troubleshooting.md#halugraph-stopped-by-itself)).

### From a terminal

Pick a folder for your project — it does not have to exist yet — and start halugraph on it:

```bash
halugraph ~/art/my-first-app
```

The first time, halugraph **initializes** the folder: it creates the project files (graphs, the node
library, the agent's manual and tools), makes it a git repository and commits everything. Then it
starts the server and prints:

```
halugraph 0.1.0 — project "my-first-app" at /home/you/art/my-first-app
halugraph: listening on http://127.0.0.1:4747/
halugraph: agent socket /home/you/art/my-first-app/util/halugraph.sock
Start your agent:  cd /home/you/art/my-first-app && claude   then say: "Read AGENTS.md and strictly follow it."
halugraph: previews on http://127.0.0.1:4748/preview/
halugraph: initialized a new project (121 files, committed 3f2a9c1)
```

The last line appears only the first time. (On Windows the socket line names a *named pipe* and the
start line names your shell — see [Start halugraph on Windows](#start-halugraph-on-windows).) The *previews* line is where your built apps are served —
on a port of their own, next to halugraph's (see [Compiling and preview](compiling-and-preview.md#the-preview)).

Open the URL in your browser (halugraph opens it for you when you start it from a terminal). Keep
this terminal running — stopping it (`Ctrl+C`) stops halugraph. Next time, run the same command:
the project is only initialized once.

Good to know:

* One halugraph runs **per project**. Several projects can run side by side; each gets its own ports
  (the first one 4747 for the editor and 4748 for previews, the next one the free ports after that).
  `halugraph list` shows what is running, `halugraph stop <folder>` stops one.
* `halugraph init <folder> --name "Night Synth" --description "A dreamy synth"` only creates the
  project, without starting it. `halugraph --help` lists every option.
* Starting halugraph in a folder that is already running just tells you where it runs (and opens the
  browser there).
* `halugraph` **without a folder** starts the project you are in (the current folder or one above it). Anywhere
  else it opens the folder window of [From the icon](#from-the-icon) — it never turns the current folder into a
  project by itself — and where no window can open it says:

  ```
  halugraph: no project here — start one with: halugraph <folder>   (halugraph . makes this folder a project)
  ```

  `halugraph .` makes the current folder a project. `halugraph stop` without a folder stops the project you are in.

## Connect the agent

A new project opens as one chat with a short [guide](editor.md#the-tutorial). Write what you want to make and press **Enter**: your message waits
until an agent is connected.

The agent is Claude Code, Codex or OpenCode, running **in your project folder**. halugraph starts it for
you: the chat shows the **Start the compiler agent** card (in the full editor the Welcome page, the Agent panel and **Start agent**
in the status bar have it).

1. Pick **Claude Code**, **Codex** or **OpenCode**. Not installed yet? The card shows the command that installs
   it, and **Open a terminal** opens a terminal for it ([more](terminal-and-agents.md#install-claude-code-codex-or-opencode)).
2. Press **Start Claude Code** (or **Start Codex**, **Start OpenCode**). A terminal tab opens at the bottom of
   the window, and halugraph starts the agent there with the words *Read AGENTS.md and strictly follow it.*
3. **The first time only,** the agent asks in that tab whether you trust this folder. It is your
   project, so say yes: in Claude Code select **Yes, I trust this folder** with the arrow keys, then
   press `Enter` (newer versions select *No, exit* first, so `Enter` alone may close it); in Codex choose **1. Trust and continue**. The very
   first time on this computer it also asks you to sign in. OpenCode asks nothing, but the first time it needs a
   model: until you set one up, halugraph starts it without those words — type `/connect` in its tab, sign in,
   then type the sentence the card shows ([more](terminal-and-agents.md#opencode-set-up-a-model-first)).

`AGENTS.md` is the agent's operating manual — halugraph put it into your project. The agent
introduces itself to halugraph and then *waits for work*. In the browser the agent chip in the menu
bar turns green, and the **Agent** panel shows it as connected — *Connected via MCP*: trusting the
folder also let Claude Code or Codex use halugraph's tools directly (OpenCode reads the project's
`opencode.json` for that), with nothing for you to set up
([Connected via MCP](agent.md#connected-via-mcp)). From now on you don't need to watch
its terminal: everything it has to say appears in halugraph (status bar, notifications, questions,
the Problems panel). See [The AI agent](agent.md) for the details, and
[Terminal and agent launcher](terminal-and-agents.md) for the terminal and the launcher.

**Prefer a terminal window of your own?** Choose **Manual instructions** in the card. Then open a second
terminal (on Windows: PowerShell, Command Prompt or Git Bash — see
[Connect Claude Code on Windows](#connect-claude-code-on-windows)):

```bash
cd ~/art/my-first-app
claude
```

(`codex` for Codex, `opencode` for OpenCode) and tell it:

> Read AGENTS.md and strictly follow it.

## Your first patch

The agent draws a graph from what you say. You can also build one yourself. Click **Full editor** at the top right; it opens with the **Welcome** page. Click **Open main graph** (or double-click `main` in the
**Explorer**, a tab next to the Preview at the lower right). The main graph starts with two nodes: a comment with hints and the **App** node — the
`output` node that *is* your app.

Let's build a button that counts its clicks:

1. **Add a button.** Drag `ui/button` from the **Library** (the tab beside the Explorer) onto the canvas (or double-click the
   empty canvas and type `button`, then Enter).
2. **Add a label.** Same for `ui/label`.
3. **Wire them.** Drag from the button's `clicked` output (right side) to the label's `text` input
   (left side). A wire appears.
4. **Say what the label does.** Click the label and write its **action** in the Inspector:
   *Show how many times the button was clicked.*
5. **Put both on the page.** Wire the button's `element` and the label's `element` outputs into the
   App node's `content` input. Everything wired into `content` becomes the page, in wire order.
6. **Describe the app.** Select the App node and write its action, e.g. *A tiny page with a big
   friendly button and the click count below it, centred on a dark background.*

```
 ┌───────────────┐            ┌──────────────┐
 │ button1       │ clicked ──▶│ text  label1 │
 │ ui/button     │            │ ui/label     │
 │       element ├──┐         │      element ├──┐
 └───────────────┘  │         └──────────────┘  │     ┌──────────────┐
                    │                           └────▶│ content  App │
                    └────────────────────────────────▶│              │
                                                      └──────────────┘
```

The finished patch also ships as an example: `examples/hello-button` in the Explorer.

## Save

Press **Ctrl+S** (on macOS: Cmd+S). Every save is a **git commit** of your graphs and node types —
you can always go back (see [Git and history](git-and-history.md)). Unsaved documents show a dot in
their tab and in the Explorer; the Save button in the menu bar shows one too.

## Compile

Press **F5** (or click **Compile** in the menu bar). halugraph saves first, takes a snapshot of your
graphs and sends a *compile* to the agent. While it works you see its progress in the status bar
and the **Compiles** panel. It may ask you a question in a dialog — answer it, or click **Later** and
answer when you are ready. Problems it finds (a contradiction, a missing wire) show up in the
**Problems** panel and as badges on the nodes; click one to jump to the node.

A compile of a small graph takes a minute or two; the very first one takes longer because the agent
installs the build tools.

## Try it

When the build is ready you get a notification and the **Preview** panel reloads with your app.
Click the button! The URL bar at the top of the Preview is a real address
(`…/preview/latest/`) — open it in its own tab. To open it on your phone, start halugraph with
`--host 0.0.0.0` (see [Compiling and preview](compiling-and-preview.md#the-preview)).

Not what you imagined? Change an action ("make the count huge and pink"), save, compile again. The
agent reuses the code of nodes you did not change, so later compiles are faster.

## Windows

halugraph runs natively on Windows 10 and 11 — no WSL needed. Everything on this page works the same
there; this section covers what is different: the installs, the three Windows shells, and how Claude
Code fits in. Keyboard shortcuts use `Ctrl`, as on Linux.

### Install on Windows

The easiest way is the installer: **Download for Windows** on [halugraph.com](https://halugraph.com/_/download)
([above](#download)). It installs halugraph into `%LOCALAPPDATA%\Programs\halugraph` for your user only, puts
**halugraph** in the Start menu and on the desktop, and adds the `halugraph` command for Command Prompt, PowerShell and
Git Bash. Its last page reminds you: *Terminals that are open now do not know the halugraph command yet; new ones do.*
It installs none of the tools below; its second page shows which are missing, with a link to each.

| install | from | good to know |
|---|---|---|
| **Node.js 22** or newer | [nodejs.org](https://nodejs.org/) (LTS) or `winget install OpenJS.NodeJS.LTS` | the installer puts `node` and `npm` on the PATH |
| **Git for Windows** | [git-scm.com](https://git-scm.com/downloads/win) or `winget install Git.Git` | brings **Git Bash** — Claude Code runs its commands in it, so it is required |
| **Python 3.8** or newer | [python.org](https://www.python.org/downloads/windows/) or `winget install Python.Python.3.12` | tick *Add python.exe to PATH*; the `py` launcher it installs works too |
| **Claude Code** (or **Codex**) | Claude Code's Windows installer (see its setup page), or `npm install -g @anthropic-ai/claude-code`; Codex: `npm i -g @openai/codex@latest` | Claude Code finds Git Bash by itself |
| **OpenCode** (instead) | `npm i -g opencode-ai@latest` (npm must run its install script), `scoop install opencode` or `choco install opencode` | runs its commands in Git Bash: the project's `opencode.json` says so, and halugraph's terminals tell it where Git Bash is |

Open a **new** terminal afterwards (a terminal only sees programs installed before it started) and
check `node --version`, `git --version`, `python --version` and `claude --version` (or `codex --version`,
`opencode --version`). From a checkout, install
halugraph as [above](#from-a-checkout) — `npm install`, `npm run build` and `npm link` work in every
Windows shell; in PowerShell type `npm.cmd` instead of `npm` if it answers *running scripts is
disabled* ([more](troubleshooting.md#running-scripts-is-disabled-on-this-system)).

Two things that look broken but are not:

* Typing `python3` may open the **Microsoft Store**. That is a Windows shortcut, not Python —
  halugraph's agent tool skips it and uses `python` or `py` ([more](troubleshooting.md#python3-opens-the-microsoft-store)).
* Typing `bash` in PowerShell or Command Prompt may start **WSL's Linux** shell instead of Git Bash.
  Open Git Bash from the Start menu ([more](troubleshooting.md#bash-starts-linux-wsl-instead-of-git-bash)).

Keep projects in a short folder on a local disk, **outside OneDrive** — `C:\Users\you\art\my first app`
is fine; the synced `Documents` or `Desktop` folders are not ([why](troubleshooting.md#projects-in-a-onedrive-folder)).

### Start halugraph on Windows

Installed with the installer, double-click **halugraph** in the Start menu or on the desktop: the folder window
opens, as in [From the icon](#from-the-icon), and no console window stays open. In a terminal, use the shell you
like. (Installed with the installer, plain `halugraph` works in PowerShell too: the installer adds no PowerShell
script. `halugraph.cmd` below is for `npm link`.)

| shell | start the project in `C:\Users\you\art\my first app` |
|---|---|
| **PowerShell** | `halugraph.cmd "$env:USERPROFILE\art\my first app"` |
| **Command Prompt** | `halugraph "%USERPROFILE%\art\my first app"` |
| **Git Bash** | `halugraph "$HOME/art/my first app"` |

In PowerShell type `halugraph.cmd`: `npm link` also installs a `halugraph.ps1`, which PowerShell prefers,
and on many computers PowerShell refuses to run scripts ([more](troubleshooting.md#running-scripts-is-disabled-on-this-system)).
Without `npm link`, use `C:\path\to\halugraph\bin\halugraph.cmd` (PowerShell, Command Prompt) or
`node /c/path/to/halugraph/bin/halugraph.js` (Git Bash).

halugraph prints the same lines as on Linux. The agent socket is a Windows *named pipe*, and the start
line is written for the shell you started halugraph from, and names it:

```
halugraph 0.1.0 — project "my first app" at C:\Users\you\art\my first app
halugraph: listening on http://127.0.0.1:4747/
halugraph: agent socket \\.\pipe\halugraph-2829bab67a9f
Start your agent (PowerShell):  Set-Location -LiteralPath 'C:\Users\you\art\my first app'; claude   then say: "Read AGENTS.md and strictly follow it."
halugraph: previews on http://127.0.0.1:4748/preview/
halugraph: initialized a new project (121 files, committed 3f2a9c1)
```

Started from Command Prompt or Git Bash, the fourth line reads:

```
Start your agent (Command Prompt):  cd /d "C:\Users\you\art\my first app" && claude   then say: "Read AGENTS.md and strictly follow it."
Start your agent (Git Bash):  cd '/c/Users/you/art/my first app' && claude   then say: "Read AGENTS.md and strictly follow it."
```

To stop halugraph press `Ctrl+C` (or `Ctrl+Break`), or close its window — all three stop it cleanly —
or run `halugraph stop` with the folder. After `Ctrl+C`, Command Prompt may ask *Terminate batch job
(Y/N)?*: halugraph has already stopped, answer either way.

halugraph only listens on `127.0.0.1` (this computer), so Windows normally does not ask about the
firewall. With `--host 0.0.0.0` (to open previews on your phone) it may ask whether Node.js may use
networks — allow **private** networks only ([more](troubleshooting.md#a-firewall-or-smartscreen-prompt)).

### Connect Claude Code on Windows

With **Start agent** there is nothing to type: halugraph starts Claude Code (or Codex, OpenCode) in a
terminal tab running Git Bash — PowerShell when Git for Windows is missing ([more](terminal-and-agents.md#what-runs-in-it)).
OpenCode, too, runs its own commands in Git Bash; started from a terminal of your own, it may need to be told
where Git Bash is ([more](troubleshooting.md#opencode-runs-its-commands-in-powershell-or-wsl)).
The rest of this section is for starting it in a terminal window of your own (**Manual instructions**).

Start Claude Code in the project folder from any of the three shells. Whichever you use, Claude Code
runs its own commands in **Git Bash** (its *Bash tool*) — that is why it needs Git for Windows. Some
Claude Code versions also offer a *PowerShell tool*; the project's `AGENTS.md` tells the agent to use
the Bash tool for everything halugraph asks of it, because the build steps are shell commands that
break in PowerShell. Without Git for Windows the agent asks you to install it.

The manual instructions — choose **Manual instructions** on the **Start the compiler agent** card (it
shows only those when terminals are off) — show three buttons above the commands when halugraph runs on
Windows: **PowerShell** (the default),
**cmd** (Command Prompt) and **Git Bash**. Pick the shell you opened; halugraph remembers the choice in
this browser, and the hands-on tour's connect step follows it. The card shows the folder command and `claude`
as two steps; its *Copy both terminal commands* button copies them as one line — for
`C:\Users\you\art\my first app`:

| button | both commands |
|---|---|
| **PowerShell** | `Set-Location -LiteralPath 'C:\Users\you\art\my first app'; claude` |
| **cmd** | `cd /d "C:\Users\you\art\my first app" && claude` |
| **Git Bash** | `cd '/c/Users/you/art/my first app' && claude` |

Use the copy buttons rather than typing: they quote the folder correctly for that shell, also when its
name contains `&`, `%`, an apostrophe or letters like `é` or `日本`. Then tell Claude Code
**"Read AGENTS.md and strictly follow it."**, as on Linux.

If PowerShell answers *running scripts is disabled on this system* when you type `claude` (Claude Code
installed with npm), type `claude.cmd` instead, or use Command Prompt — the card suggests that under
the PowerShell commands ([more](troubleshooting.md#running-scripts-is-disabled-on-this-system)).

**WSL instead?** You can also run everything inside WSL and follow the Linux instructions. Keep
halugraph and Claude Code on the same side — both in WSL or both on Windows: the agent's tool finds
halugraph through the project folder, which has a different name on each side.

## Where to go next

* **Help → Hands-on tour** walks through *Your first patch* interactively; **Help → Tutorial** starts the guide in the chat.
* Open the examples in `graphs/examples/`: a synth, shader art, an image filter, a music visualizer
  and a two-voice synth built from a [subgraph](subgraphs.md).
* Open [examples/sketch-to-app](graph:examples/sketch-to-app): its App carries a hand-drawn layout
  sketch the agent builds the page from, and its chime node carries the sound the app plays. Show the
  agent what you mean the same way — draw a sketch, paste a screenshot, record a sound: see
  [Attachments](attachments.md).
* Read [Concepts](concepts.md) to understand what you just did, and
  [Keyboard and mouse](keyboard-and-mouse.md) to patch faster.
