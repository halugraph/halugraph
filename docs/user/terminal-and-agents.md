# Terminal and agent launcher

halugraph has terminals built in, and it can start the AI agent in one of them for you. You don't need
a second terminal window: press **Start agent**, answer one question the first time, and the agent is
connected.

This page covers the terminal, starting **Claude Code** or **Codex**, installing them, what is safe and
what to do when something does not work. What the agent does once it runs is in
[The AI agent](agent.md).

## The terminal

A terminal is a text window where you type commands. halugraph's terminals run on your computer, in your
project folder. They work like any other terminal: run `git log`, `npm install`, or start a program.

**Open one:**

* **View → Terminal**, or `` Ctrl+` ``: shows the terminal you used last. When none is open, it opens a
  new one.
* **View → New terminal**, or `` Ctrl+Shift+` ``: always opens another one.

Terminals open as tabs in the bottom area, next to **Problems**, **Agent**, **Compiles** and
**History**. Move them like any panel: drag a tab next to your graph, or float it. The tab's name follows
the program (*bash*, *Git Bash*, *Claude Code* …); hover it for the full title. The strip at the bottom
of a terminal says what runs in it and whether it is *Running*, *Reconnecting…* or *Exited with code 0*.

### What runs in it

| your computer | the terminal runs |
|---|---|
| Linux, macOS | your login shell — the one in `$SHELL` (often bash or zsh), else `/bin/sh` |
| Windows | **Git Bash** when Git for Windows is installed, else **Windows PowerShell** |

On Windows, type `powershell` or `cmd` inside Git Bash to use those shells instead. halugraph never uses
WSL's Linux `bash` for a terminal.

Every terminal starts in the project folder and knows where halugraph is: `HALUGRAPH_URL` holds its
address and `HALUGRAPH_ROOT` the project folder. So `tools/cmd/halugraph-client ping` works there at
once.

### Keys

While a terminal has the keyboard, **every key goes to the program in it**: `Ctrl+S` does not save your
graph, `F5` does not compile and `Ctrl+C` stops the running program, as in any terminal. These keys belong
to the terminal itself:

| keys | what it does |
|---|---|
| `Ctrl+Shift+C` · `Ctrl+Shift+V` | copy the selected text · paste (macOS: `Cmd+C` · `Cmd+V`) |
| `Ctrl+Shift+F` | find in the terminal's text (`Enter` / `Shift+Enter`: next / previous, `Esc` closes) |
| `` Ctrl+` `` | back to where you were before (the graph, the Inspector …) |
| `` Ctrl+Shift+` `` | another terminal |

When halugraph runs on Windows, `Ctrl+V` pastes too, and `Ctrl+C` copies while text is selected. `Tab`
completes names in the shell, so `` Ctrl+` `` is the way out. The full list, and the keys a browser never
lets a page have (`Ctrl+W` …), is in [Keyboard and mouse › Terminal](keyboard-and-mouse.md#terminal).

### Copy, paste, find and links

Right-click in a terminal for **Copy**, **Paste**, **Select all**, **Clear**, **Find…**, **Screen reader
mode** and **Close terminal**. Web addresses in the text are links: click one to open it in a new browser
tab. A path of this project, such as `graphs/main.yml` or `nodes/ui/button.yaml`, opens that graph or node
type in the editor.

**Screen reader users:** turn on **Screen reader mode** in the right-click menu, or run
*Toggle terminal screen reader mode* from the command palette (`Ctrl+Shift+P`). The terminals then read
out their text and announce new output. This browser remembers the choice.

### Closing, reloading and restarting

* **Close a terminal** with the ✕ on its tab, a middle-click on the tab, or **Close terminal** in its
  right-click menu. When a program still runs in it, halugraph asks first (*Close terminal?*). Closing
  ends everything started in that terminal.
* **The shell ends** (you typed `exit`): the tab stays, with the last output and a **Restart** button
  that starts the same shell — or the same agent — again in the same place.
* **Reloading the page, or closing the browser,** does not stop the terminals. Open halugraph again and
  they come back, with their recent output (about the last megabyte).
* **Stopping halugraph** ends every terminal and every program in it — also an agent you started there.
  After you start halugraph again, the old tabs say *Ended — the halugraph server restarted*; press
  **Restart** in one to start it again.
* Up to 8 terminals can run at the same time. Close one to open another.
* Two browser windows on the same project show the same terminals. When their sizes differ, the window
  that was opened or resized last sets the size for both.

## Start the agent

The **Start the compiler agent** card is wherever halugraph needs an agent and none is connected:

* the **Agent** panel and the **Welcome** page;
* the **Preview**, while there is no build yet;
* **Start agent** at the left of the status bar — a menu with the same choices;
* the tutorial's step *Connect the agent*, where **Do it for me** starts the agent you chose.

It offers three choices:

| choice | what happens |
|---|---|
| **Claude Code** | halugraph starts Claude Code in a new terminal tab |
| **Codex** | the same with OpenAI's Codex |
| **Manual instructions** | the commands to start the agent in a terminal window of your own |

Under each agent the card says what halugraph found on this computer: *Checking…*, *Ready · 2.1.285*
(the version), *Not installed*, *Needs an update* or *Unknown — could not check* (you can still try). When
nothing is chosen yet, it picks the first agent that is ready. Your choice is remembered for this project
in this browser.

Press **Start Claude Code** (or **Start Codex**). The card shows three steps: *Open a terminal tab*,
*Start Claude Code*, *Connect to halugraph*. In the new tab halugraph types the start command for you:

```
claude "Read AGENTS.md and strictly follow it."
codex "Read AGENTS.md and strictly follow it."
```

The agent reads `AGENTS.md`, its manual in your project, and says hello. The card turns green
(*Claude Code is connected*), and the agent waits for work: press **Compile** (`F5`) or write to it in
the Agent panel. The **first time** in a project, the agent asks you a question in its tab before it
can connect; see [The first time: trust the folder](#the-first-time-trust-the-folder).

Good to know:

* **Open its terminal** (in the Agent panel and on the Welcome page) shows the agent's tab. Look there
  when the agent asks for a permission, or to watch what it does.
* When the agent quits, its tab stays open as a normal shell. **Start** in the card starts it again in
  a new tab — or press `↑` and `Enter` in the old tab (the start command is in the shell's history).
  Your queued compiles and messages wait for it.
* With an agent already connected, the card warns you: a second agent would compete with the first for
  the same work. The status bar and **Do it for me** never start a second one: when your agent is still
  starting in a tab, they show that tab (*Running in a terminal tab — show it*).
* After 25 seconds without a hello, the card says: *Still waiting for Claude Code to connect. It may be
  asking you something, or it may have stopped — look at its terminal tab.* It offers **Try again**.

### Manual instructions

Choose **Manual instructions** to run the agent in a terminal window of your own, as before halugraph had
terminals. The card shows the two commands (go to the project folder, start `claude`) with copy buttons;
for Codex run `codex` instead. Then tell the agent **"Read AGENTS.md and strictly follow it."** When
halugraph runs on Windows, the card has buttons for PowerShell, cmd and Git Bash; see
[Getting started › Connect Claude Code on Windows](getting-started.md#connect-claude-code-on-windows).
When terminals are off, the card shows only these instructions.

## Install Claude Code or Codex

When the agent you picked is *Not installed*, the card shows the command that installs it. Both use
Node.js, which halugraph already needs:

| agent | install | update |
|---|---|---|
| **Claude Code** | `npm install -g @anthropic-ai/claude-code` | `npm install -g @anthropic-ai/claude-code@latest` |
| **Codex** | `npm i -g @openai/codex@latest` | `npm i -g @openai/codex@latest` |

1. Press **Open a terminal** in the card (or `` Ctrl+Shift+` ``), paste the command (copy button) and
   press `Enter`.
2. Press **Check again**. The agent now shows *Ready*.
3. Still *Not installed*? Some installers put the program in a new folder that only terminals opened
   afterwards know about. Quit halugraph and start it again from a new terminal window, so it can find
   what you installed.

Claude Code also has installers of its own (its setup page lists them; on Windows see
[Getting started › Install on Windows](getting-started.md#install-on-windows)). Either way works.

The very first time you use Claude Code or Codex on a computer, it asks you to sign in with your account.
Do that in its terminal tab: when it shows a web address, click it to sign in in your browser.

**Codex says *Needs an update*?** That is the old 2025 Codex (version `0.1.…`). It cannot follow
`AGENTS.md`, so halugraph will not start it. Run `npm i -g @openai/codex@latest`, then **Check again**.

## The first time: trust the folder

The first time an agent starts in a project folder, it asks whether you trust the folder. It asks once
per folder. It is your own project, so the answer is yes:

* **Claude Code** shows a *Quick safety check* with two answers, **Yes, I trust this folder** and
  **No, exit**. Look at which one is selected (the `❯` in front of it) before you press `Enter`: newer
  versions of Claude Code select **No, exit** first, so `Enter` straight away closes Claude Code. Click
  into its terminal tab, press the arrow keys to select **Yes, I trust this folder**, then press `Enter`.
* **Codex** asks *Trust this folder?*. Choose **1. Trust and continue**. This also turns on halugraph's
  settings for Codex (the files in the project's `.codex/` folder).

Trusting the folder also connects the agent to halugraph **via MCP**: the project's settings
(`.mcp.json`, `.claude/settings.json`, `.codex/config.toml`) start halugraph's MCP server and allow its
tools, so no further question follows ([Connected via MCP](agent.md#connected-via-mcp)). Should Claude
Code still ask *New MCP server found in this project: halugraph*, choose **Use this MCP server**. (*Use
this and all future MCP servers in this project* works too, but also allows servers someone adds later;
*Continue without using this MCP server* makes the agent use the command-line client instead.)

Picked **No, exit** by mistake? Claude Code closes, and its tab shows a shell prompt again. halugraph cannot
tell from outside that it closed, so after 25 seconds the card says it may have stopped and offers
**Try again** (or press `↑` and `Enter` in that tab: the start command is in the shell's history). Codex
keeps running when you say no, but cannot reach halugraph (see
[Codex cannot reach halugraph](#codex-cannot-reach-halugraph)).

## Claude Code or Codex?

Both compile your graphs the same way: they follow the same `AGENTS.md`, use the same halugraph tools
(via MCP, or the command-line client), and report in the same panels. Use the one you have an account
for. halugraph has been developed and tested mostly with Claude Code; Codex support is new.

What you notice:

* **Claude Code** asks before commands its settings do not allow (`.claude/settings.json` in your
  project allows everything a compile needs). Answer in its tab.
* **Codex** works in its *sandbox*. It can change files in your project folder, but its commands
  cannot use the network. halugraph's MCP server runs outside the sandbox anyway (it only talks to
  halugraph on this computer), and the command-line client is allowed out of it (by `.codex/rules/` in
  your project, once you trusted the folder). Anything else that needs more, such as installing
  packages with npm, Codex asks you first in its tab.

If you cannot trust the folder in Codex, start it yourself with the network open for every command.
This is less safe, so it is not the default:

```
codex -s workspace-write -c sandbox_workspace_write.network_access=true "Read AGENTS.md and strictly follow it."
```

## Safety

A terminal can do anything you can do on your computer: read, change and delete your files, and run
programs. The same holds for an agent running in it. halugraph keeps the terminals for you only:

* **Only on this computer.** By default halugraph listens on `127.0.0.1`, which only this computer can
  reach. If you start it with `--host 0.0.0.0` (to try previews on your phone), the terminals are
  switched off, because other machines could reach them. `--allow-remote-terminal` switches them on
  anyway, and halugraph prints a warning: then anyone who can open halugraph from another machine can
  run commands as you. Use it only on a network you fully trust.
* **Not from other web pages.** Other websites in your browser, and the apps you build in the Preview,
  cannot open or use your terminals. Each start of halugraph makes a new secret key that only its own
  page has.
* **A shared computer** is different. People who are logged in to the same computer at the same time
  could reach your terminals (as they can reach the rest of halugraph). On a shared computer, start
  halugraph with `--no-terminal`.
* **Switch them off** with `--no-terminal`, or by setting `HALUGRAPH_NO_TERMINAL=1` before you start
  halugraph. The agent card then shows only the manual instructions.

## When something does not work

### "The terminal is not available"

The terminal tab, and the agent card, then say why. halugraph also prints the reason when it starts
(*halugraph: terminals unavailable — …*).

| the reason says | what it means |
|---|---|
| `terminals are turned off (--no-terminal / HALUGRAPH_NO_TERMINAL)` | halugraph was started with `--no-terminal`, or `HALUGRAPH_NO_TERMINAL=1` is set. Start it without them |
| `the server listens on 0.0.0.0, which other machines can reach — start halugraph with --allow-remote-terminal to allow terminals anyway` | started with `--host`; see [Safety](#safety). Start without `--host` to get the terminals back |
| `no terminal backend could be loaded (…)` | the part of halugraph that runs terminals is missing. Run `npm install` and `npm run build` again in the halugraph folder (a work-in-progress build ships it already). On Linux and macOS, halugraph can also use Python 3 for this |

You can always use [Manual instructions](#manual-instructions) instead.

### The agent never connects

The card stays at *Claude Code is starting in its terminal tab…* (or *Codex is …*), and after 25 seconds
says it may be asking you something. Press **Open its terminal** and look:

* **A question** — answer it there. The first time it is the trust question
  ([above](#the-first-time-trust-the-folder)); the very first time on a computer, the sign-in.
* **A permission prompt** — the agent wants to run a command; allow it.
* **An error, or a shell prompt** — the agent stopped. Read the last lines, then **Try again**.

For everything else, see [Troubleshooting › The agent does not connect](troubleshooting.md#the-agent-does-not-connect).
Connected, but *via the command-line client* where you expected MCP? See
[Troubleshooting › The agent is not connected via MCP](troubleshooting.md#the-agent-is-not-connected-via-mcp).

### Codex cannot reach halugraph

Codex tells you *cannot reach halugraph from inside the Codex sandbox*. That happens when the folder is
not trusted yet, so Codex keeps halugraph's tool inside its sandbox. Close Codex's tab, press **Start
Codex** again and choose **1. Trust and continue**. If you cannot trust the folder, use the command in
[Claude Code or Codex?](#claude-code-or-codex).

### "Not installed", but I installed it

halugraph looks for `claude` and `codex` in the folders it knew about when it started. Press **Check
again**. If it still says *Not installed*, the installer used a new folder: quit halugraph and start it
again from a new terminal window. In that window, `claude --version` (or `codex --version`) must work.

### "too many terminals"

Up to 8 terminals run at once. Close one (or type `exit` in it) and try again. When **Start** fails
for this reason, the card says *did not start* and a notification says why.

### "This page has no terminal token"

You opened halugraph from a saved copy of the page, or from an address other than the one halugraph
printed. Open the printed address (`http://127.0.0.1:4747/` or similar). After halugraph restarts, an
open page fetches the new key by itself; there is no need to reload.

### Windows: Git Bash quirks

These come from Git Bash itself on Windows, not from halugraph:

* **Emoji you type or paste at the Git Bash prompt arrive as `�`** (in Windows PowerShell sometimes too). Emoji that programs print look
  fine. Put emoji into a file with an editor instead of typing them at the prompt.
* **`Ctrl+C` is sometimes not taken** while a program waits for you to type. Press it again.
* **The first key after the terminal changed size** (you dragged a splitter) is sometimes lost. Type it
  again.
* **Big pastes are slow**, about 7 KB per second. Nothing is lost; wait until the paste is through.

### Keys do not reach the terminal

`Ctrl+W`, `Ctrl+T`, `Ctrl+N` and a few others belong to the browser: no web page ever gets them. In a
shell use `Alt+Backspace` instead of `Ctrl+W` to delete a word. See
[Keyboard and mouse › Terminal](keyboard-and-mouse.md#terminal).

### Developing halugraph itself (`npm run dev`)

The terminals work in dev mode too. If a terminal says the page has no terminal token, the halugraph
server was not running yet when the page loaded: reload the page once it runs.
