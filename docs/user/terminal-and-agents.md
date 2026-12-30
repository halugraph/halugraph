# Terminal and agent launcher

halugraph has terminals built in, and it can start the AI agent in one of them for you. You don't need
a second terminal window: press **Start agent**, answer one question the first time, and the agent is
connected.

This page covers the terminal, starting **Claude Code**, **Codex** or **OpenCode**, installing them, what is
safe and what to do when something does not work. What the agent does once it runs is in
[The AI agent](agent.md).

## The terminal

A terminal is a text window where you type commands. halugraph's terminals run on your computer, in your
project folder. They work like any other terminal: run `git log`, `npm install`, or start a program.

**Open one:**

* **View → Terminal**, or `` Ctrl+` ``: shows the terminal you used last. When none is open, it opens a
  new one.
* **View → New terminal**, or `` Ctrl+Shift+` ``: always opens another one.

Terminals open as tabs in the bottom area, next to **Problems**, **Compiles** and **History**. Move them like any panel: drag a tab next to your graph, or float it. The tab's name follows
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
address and `HALUGRAPH_ROOT` the project folder (`HALUGRAPH_TERMINAL` names the terminal itself). So `tools/cmd/halugraph-client ping` works there at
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

### On a phone or tablet

By touch, a row of keys stands below the terminal: **Esc**, **Tab**, **Ctrl**, **Paste**, **Scroll**, the arrows and **Enter**.

| to do this | do that |
|---|---|
| Move in a menu | Swipe up or down: a short swipe is one step. The arrow keys do the same |
| Choose | **Enter** |
| Type | Tap the terminal; the keyboard opens |
| Scroll back | Two fingers, or press **Scroll** and use one. The next key ends it |
| Open a link | Tap it |
| Copy | Hold your finger on a word or a link, then **Copy** or **Copy link** |
| Paste | **Paste**. If your browser does not allow it, a field opens: hold your finger on it and choose Paste |
| Stop a program | **Ctrl**, then **C** on the keyboard |

### Copy, paste, find and links

Right-click in a terminal for **Copy**, **Paste**, **Select all**, **Clear**, **Find…**, **Screen reader
mode** and **Close terminal**. Web addresses in the text are links: click one to open it in a new browser
tab. A path of this project, such as `graphs/main.yml` or `nodes/ui/button.yaml`, opens that graph or node
type in the editor.

**Programs that use the mouse** — Claude Code's full-screen view (Claude Code may choose it by itself),
OpenCode, `vim` with the mouse on — get your drags themselves: a plain drag goes to the program, not to the
terminal, and `Ctrl+Shift+C` then has nothing to copy. Claude Code selects text with it and copies it by
itself, and halugraph puts that text on the clipboard while its terminal has the keyboard: just paste it. To
select in the terminal instead, hold **Shift** while you drag (**Option** on macOS) and copy with
`Ctrl+Shift+C`; the selection stays while you move the mouse, until you copy, click or type. If the browser
refuses a copy, halugraph says so.

**Screen reader users:** turn on **Screen reader mode** in the right-click menu, or run
*Toggle terminal screen reader mode* from the command palette (`Ctrl+Shift+P`). The terminals then read
out their text and announce new output. This browser remembers the choice.

### Hiding

**Hide** puts the terminal away. Nothing ends: the program runs on, and you get the same terminal back.

| where | hide it | show it again |
|---|---|---|
| Full editor | **Hide**, at the right end of the terminal's row of tabs. In a narrow panel it is only a line | **View → Terminal** or `` Ctrl+` `` |
| [Simple view](editor.md#simple-view) | **Terminal** in the top bar, or **Hide** above the terminal | **Terminal** in the top bar |
| Phone | **Hide** at the top right; it leads to the chat | **More → Terminal** |

The ✕ on a tab and **Close** below the terminal are different: they end what runs in it.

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
* the conversation of the [simple view](editor.md#simple-view), and the guide of a new project;
* the hands-on tour's step *Connect the agent*, where **Do it for me** starts the agent you chose.

It offers four choices:

| choice | what happens |
|---|---|
| **Claude Code** | halugraph starts Claude Code in a new terminal tab |
| **Codex** | the same with OpenAI's Codex |
| **OpenCode** | the same with OpenCode, an open-source agent that works with many AI providers |
| **Manual instructions** | the commands to start the agent in a terminal window of your own |

Under each agent the card says what halugraph found on this computer: *Checking…*, *Ready · 2.1.285*
(the version), *Not installed*, *Needs an update* or *Unknown — could not check* (you can still try). When
nothing is chosen yet, it picks the first agent that is ready. Your choice is remembered for this project
in this browser.

Press **Start Claude Code** (or **Start Codex**, **Start OpenCode**). The card shows three steps: *Open a
terminal tab*, *Start Claude Code*, *Connect to halugraph*. In the new tab halugraph types the start command
for you:

```
claude "Read AGENTS.md and strictly follow it."
codex "Read AGENTS.md and strictly follow it."
opencode --prompt "Read AGENTS.md and strictly follow it."
```

The agent reads `AGENTS.md`, its manual in your project, and says hello. The card turns green
(*Claude Code is connected*), and the agent waits for work: press **Compile** (`F5`) or write to it in
the Agent panel. The **first time** in a project, Claude Code and Codex ask you a question in their tab
before they can connect; see [The first time: trust the folder](#the-first-time-trust-the-folder).

**OpenCode without a model.** OpenCode needs a model, and it has a free one of its own that it uses
quietly when you have not set up yours ([OpenCode: set up a model first](#opencode-set-up-a-model-first)). So
while halugraph sees no model set up for OpenCode, it starts just

```
opencode
```

— nothing goes to a model before you choose one. The card then says *OpenCode started without the first
prompt. Set up a model in it (type /connect), then type:* and shows the sentence with a copy button. In
OpenCode's tab type `/connect`, pick your provider and sign in, then type (or paste) **Read AGENTS.md and
strictly follow it.** and press `Enter`. The next start passes the sentence by itself.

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
  (For OpenCode started without the first prompt it repeats what to type.)

### Manual instructions

Choose **Manual instructions** to run the agent in a terminal window of your own, as before halugraph had
terminals. The card shows the two commands (go to the project folder, start `claude`) with copy buttons;
for Codex run `codex` instead, for OpenCode `opencode`. OpenCode needs a model first: type `/connect` in it
(or run `opencode auth login` before you start it) — otherwise your project goes to its free trial model
([why](#opencode-set-up-a-model-first)). Then tell the agent **"Read AGENTS.md and strictly follow it."** When
halugraph runs on Windows, the card has buttons for PowerShell, cmd and Git Bash; see
[Getting started › Connect Claude Code on Windows](getting-started.md#connect-claude-code-on-windows).
When terminals are off, the card shows only these instructions.

## Install Claude Code, Codex or OpenCode

When the agent you picked is *Not installed*, the card shows the command that installs it. They all use
Node.js, which halugraph already needs:

| agent | install | update |
|---|---|---|
| **Claude Code** | `npm install -g @anthropic-ai/claude-code` | `npm install -g @anthropic-ai/claude-code@latest` |
| **Codex** | `npm i -g @openai/codex@latest` | `npm i -g @openai/codex@latest` |
| **OpenCode** | `npm i -g opencode-ai@latest` | `npm i -g opencode-ai@latest` |

1. Press **Open a terminal** in the card (or `` Ctrl+Shift+` ``), paste the command (copy button) and
   press `Enter`.
2. Press **Check again**. The agent now shows *Ready*.
3. Still *Not installed*? Some installers put the program in a new folder that only terminals opened
   afterwards know about. Quit halugraph and start it again from a new terminal window, so it can find
   what you installed.

Claude Code also has installers of its own (its setup page lists them; on Windows see
[Getting started › Install on Windows](getting-started.md#install-on-windows)). Either way works. So does
OpenCode (<https://opencode.ai/docs/> lists Homebrew, Scoop, Chocolatey and more) — but with npm, let npm
run OpenCode's **install script**: it picks the program for your computer. Installed with pnpm or with
`--ignore-scripts`, `opencode` cannot start.

The very first time you use Claude Code or Codex on a computer, it asks you to sign in with your account.
Do that in its terminal tab: when it shows a web address, click it to sign in in your browser. OpenCode asks
for no account: it needs a model, which you set up once
([OpenCode: set up a model first](#opencode-set-up-a-model-first)).

**Codex says *Needs an update*?** That is the old 2025 Codex (version `0.1.…`). It cannot follow
`AGENTS.md`, so halugraph will not start it. Run `npm i -g @openai/codex@latest`, then **Check again**.

**OpenCode says *Needs an update*?** The card says: *This `opencode` is an old or different program, or its
installation did not finish: halugraph cannot use it.* Version `0.…` is an OpenCode from before 1.0, or the
archived Go program of the same name (now called Crush); without a version it was installed without its
install script. Run `npm i -g opencode-ai@latest`, then **Check again**. If the old one still comes first,
uninstall it. An OpenCode **older** than the versions halugraph was checked with still starts; the card then
suggests updating it (`opencode upgrade`) should halugraph's tools be missing or every command ask. A
**preview build** (`opencode-ai@beta`, `@next` or `@dev`, whose version reads `0.0.0-beta-…`) starts too; the
card says halugraph was checked with releases.

## The first time: trust the folder

The first time an agent starts in a project folder, it asks whether you trust the folder. It asks once
per folder. It is your own project, so the answer is yes (on halugraph.com, a project imported from a `.zip` or
from GitHub with agent files that differ from halugraph's own gets a note instead — read it first:
[halugraph.com](cloud.md#the-agent-in-your-workspace)):

* **Claude Code** asks *Trust this folder?* (older versions: *Quick safety check*) with two answers, **Yes, I trust this folder** and
  **No, exit**. Look at which one is selected (the `❯` in front of it) before you press `Enter`: newer
  versions of Claude Code select **No, exit** first, so `Enter` straight away closes Claude Code. Click
  into its terminal tab, press the arrow keys to select **Yes, I trust this folder**, then press `Enter`.
* **Codex** asks *Trust this folder?*. Choose **1. Trust and continue**. This also turns on halugraph's
  settings for Codex (the files in the project's `.codex/` folder).
* **OpenCode** asks no trust question: it reads the project's `opencode.json` at once and starts
  halugraph's MCP server. Its first time is about the model instead — see
  [OpenCode: set up a model first](#opencode-set-up-a-model-first).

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

### OpenCode: set up a model first

OpenCode works with many AI providers, so before it can do anything it needs a **model**. Set one up
once: type `/connect` in OpenCode, or run `opencode auth login` in a terminal tab, and pick your
provider — GitHub Copilot and ChatGPT (*ChatGPT Pro/Plus*) sign in with your account, others (OpenAI,
OpenRouter, Anthropic …) take an API key. Anthropic's models work only with an API key, not with a Claude
subscription. The card under **Start OpenCode** says the same: *Before the first start: OpenCode asks no
question, but it needs a model.*

halugraph looks for a model before it starts OpenCode: a sign-in OpenCode saved (its `auth.json`), a
`"model"` or `"provider"` in your OpenCode settings or in the project's `opencode.json`, or a provider's API
key in a variable that halugraph itself was started with — `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`OPENROUTER_API_KEY`, `GEMINI_API_KEY` and a few more of the big providers. Keys of other tools, such as
`TAVILY_API_KEY`, do not count: OpenCode would not use them for a model. Until halugraph sees a model, it starts
OpenCode without the first prompt (see [Start the agent](#start-the-agent)). A key it does not know, or one set
only in your shell's profile, is not seen — then you type the prompt once; nothing is lost.

**The free model.** Without a model of yours, OpenCode quietly uses a free trial model of OpenCode Zen,
whose makers say they use this time to collect feedback and improve the model — so your project's files go
there. halugraph therefore never sends the first prompt before it sees your own model. You may still pick
OpenCode Zen yourself. To turn it off for good, add this to your own OpenCode settings,
`~/.config/opencode/opencode.json`:

```
"disabled_providers": ["opencode"]
```

On halugraph.com the OpenCode card also offers **halugraph AI** (see [halugraph AI](cloud.md#halugraph-ai)): no
sign-in, a daily budget, and the line `/tmp/halugraph-ai/opencode --prompt "Read AGENTS.md and strictly follow it."`.
It starts by itself when you open a project ([more](cloud.md#halugraph-ai)).
You choose it under **Model for OpenCode**; the other choice, **Your own AI**, is the model you set up here.

## Claude Code, Codex or OpenCode?

All three compile your graphs the same way: they follow the same `AGENTS.md`, use the same halugraph tools
(via MCP, or the command-line client), and report in the same panels. Use the one you have an account
for. halugraph has been developed and tested mostly with Claude Code; Codex and OpenCode support are new.

What you notice:

* **Claude Code** asks before commands its settings do not allow (`.claude/settings.json` in your
  project allows everything a compile needs). Answer in its tab. Started in halugraph's terminal, it loads the
  project's plugins (frontend-design, Anthropic's example skills)
  ([Skills and plugins](agent.md#skills-and-plugins)); all three agents use halugraph's own skills.
* **Codex** works in its *sandbox*. It can change files in your project folder, but its commands
  cannot use the network. halugraph's MCP server runs outside the sandbox anyway (it only talks to
  halugraph on this computer), and the command-line client is allowed out of it (by `.codex/rules/` in
  your project, once you trusted the folder). Anything else that needs more, such as installing
  packages with npm, Codex asks you first in its tab.
* **OpenCode** has no sandbox. What it may do without asking comes from the project's `opencode.json`:
  the commands and edits `.claude/settings.json` allows Claude Code, plus a few everyday commands; like Claude
  Code it refuses global, Python and browser installs and another agent's run; it asks in its tab before anything
  else ([OpenCode's permissions](agent.md#opencodes-permissions)). It works with
  the provider you choose, and its subagents (helpers for big compiles) run in the foreground: while they
  work, the agent posts no updates.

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

The card stays at *Claude Code is starting in its terminal tab…* (or *Codex is …*, *OpenCode is …*), and
after 25 seconds says it may be asking you something. Press **Open its terminal** and look:

* **A question** — answer it there. The first time it is the trust question
  ([above](#the-first-time-trust-the-folder)); the very first time on a computer, the sign-in.
* **A permission prompt** — the agent wants to run a command; allow it.
* **OpenCode waits for you to type** — halugraph started it without the first prompt (no model set up
  yet): type `/connect`, sign in, then type the sentence the card shows.
* **An error, or a shell prompt** — the agent stopped. Read the last lines, then **Try again**.

For everything else, see [Troubleshooting › The agent does not connect](troubleshooting.md#the-agent-does-not-connect).
Connected, but *via the command-line client* where you expected MCP? See
[Troubleshooting › The agent is not connected via MCP](troubleshooting.md#the-agent-is-not-connected-via-mcp).

### Codex cannot reach halugraph

Codex tells you *cannot reach halugraph from inside the Codex sandbox*. That happens when the folder is
not trusted yet, so Codex keeps halugraph's tool inside its sandbox. Close Codex's tab, press **Start
Codex** again and choose **1. Trust and continue**. If you cannot trust the folder, use the command in
[Claude Code, Codex or OpenCode?](#claude-code-codex-or-opencode).

### OpenCode has no halugraph tools

OpenCode starts halugraph's MCP server only from the project's `opencode.json`, and only in the project
folder itself (in a folder inside it, the server's path does not fit). **Start agent** always starts it
there. Without them it still connects through the command-line client. Check in a terminal tab of the
project:

```
opencode mcp list
```

`halugraph` must be listed as *connected* (also while halugraph is not running). If the project has no
`opencode.json` — it was made before halugraph supported OpenCode, and the launcher's card says so — OpenCode
also lacks halugraph's permission rules there and runs every command without asking. Run this in a terminal
tab of the project; it adds the template files the project is missing and changes none:

```
halugraph init .
```

Then quit OpenCode and press **Start agent** again. More in
[Troubleshooting › The agent is not connected via MCP](troubleshooting.md#the-agent-is-not-connected-via-mcp).

### Selecting text in Claude Code's or OpenCode's tab

Claude Code (in its full-screen view) and OpenCode use the mouse themselves (the wheel scrolls their views),
so a plain drag goes to the program, not to the terminal. Claude Code selects with it and copies at once:
paste it (`Ctrl+Shift+V` in a terminal). To select in the terminal itself, hold **Shift** while you drag (**Option**
on macOS), then press `Ctrl+Shift+C`. A key or a click before you copy ends that selection: the program gets
it. (On macOS this is not verified yet.)

### "Not installed", but I installed it

halugraph looks for `claude`, `codex` and `opencode` in the folders it knew about when it started. Press
**Check again**. If it still says *Not installed*, the installer used a new folder: quit halugraph and start
it again from a new terminal window. In that window, `claude --version` (or `codex --version`,
`opencode --version`) must work.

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
