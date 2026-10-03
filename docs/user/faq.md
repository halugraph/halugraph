# FAQ

## Do I need to know how to code?

No. You patch nodes and describe in plain words what they should do; the agent writes the code.
Knowing a little about how things work (what an oscillator is, what a shader does) helps you write
precise actions — and the node library's descriptions and the [Node reference](docs:node-reference)
explain every node.

## Which AI does halugraph use?

The agent is **Claude Code** (Anthropic), **Codex** (OpenAI) or **OpenCode** (open source, for many AI
providers), with your own account. halugraph starts it for you in a terminal tab (**Start agent**), or you
run it yourself in the project folder ([more](terminal-and-agents.md#start-the-agent)). halugraph never talks
to an AI service directly: it hands work to the agent through its own tools on your computer — over MCP, the
tool connection built into these agents, or a small command-line tool — and the agent writes files in your
project.

OpenCode works with the provider you choose — GitHub Copilot, ChatGPT, or an API key of Anthropic, OpenAI,
OpenRouter and others. Without a model of yours it quietly uses a free trial model of OpenCode Zen, whose
makers say they collect feedback with it; so halugraph starts OpenCode without the first prompt until you have
set up a model ([more](terminal-and-agents.md#opencode-set-up-a-model-first)).

## Is my work sent anywhere?

halugraph runs on your computer and only listens on `127.0.0.1` (your machine) by default. The agent
(Claude Code, Codex or OpenCode) sends what it reads — your graphs, node types, the generated code — to its AI
service to do its work (OpenCode: to the provider you chose), like any use of these agents. The apps you build
are static files on your disk.

## What is MCP? Do I have to set it up?

MCP (the *Model Context Protocol*) is the standard way AI agents use the tools of another program.
halugraph offers its tools — wait for your compiles, ask you a question, report progress and problems,
look at the pictures you attached — to Claude Code, Codex and OpenCode over MCP. You set up nothing: every
new project carries the settings, and the agent picks them up once you trusted the project folder (the
one question it asks the first time; OpenCode asks none and reads them at once). The Agent panel then says *Connected via MCP*. Without it the
agent uses a small command-line tool and says *Connected via the command-line client* — that works the
same. See [Connected via MCP](agent.md#connected-via-mcp).

## Do I need a separate terminal window?

No. halugraph has terminals built in (**View → Terminal**, `` Ctrl+` ``), and **Start agent** runs the
agent in one of them. You only need a terminal of your own to start halugraph itself. See
[Terminal and agent launcher](terminal-and-agents.md).

## Can I use it offline?

Patching, saving and the history work offline. Compiling needs the agent, which needs its AI service,
and the very first compile of a project downloads the build tools (Vite, TypeScript) with npm.

## How long does a compile take?

A small graph takes a minute or two; the first compile of a project takes a few minutes longer
(installing the tools). Later compiles start from a copy of the previous app — its code and the
libraries it installed — and only rewrite the nodes you changed, so small edits are quick. You can keep
patching while it compiles.

## Why did the agent build something different from what I meant?

Actions are read literally, and where they are vague the agent guesses — it writes every guess down.
Look at the **Problems** panel (warnings are its assumptions) and at `plan.md` of the compile (its
reading of your app, one line per node). Then make the action more precise ("the circle should be
*small*, about 40 px, and pulse *slowly*, once per second") and compile again.

## Can I show the agent a picture instead of describing it?

Yes — attach it to a node. A layout sketch on the App, a screenshot of an app you like, a photo of a
paper mock-up: the agent looks at every picture and PDF you attach and builds from it. Draw one right
in halugraph with **Sketch…**, or paste a screenshot with `Ctrl+V`. The agent cannot hear sounds, so
describe the ones you attach. See [Attachments](attachments.md).

## Can my app play my own samples or show my own pictures?

Yes. Attach the file to the node that uses it — a sample to `media/audio`, a picture to `media/image`,
a table to `data/csv` — as an **embed**, and it is shipped inside the app. Or drop the file on empty
canvas: halugraph makes the right node for it.

## Can I edit the generated code?

You can — it is in `agents/compiles/<id>/app/`, one file per node. The next compile starts from a copy
of the latest successful app, but the agent rewrites the code of every node you change in the graph, so
hand edits do not last. To keep a change, put it into the node's action (or its node type), or ask the
agent to. The generated code is a great way to see *how* your action
was understood.

## Where is my app? How do I publish it?

The newest build is in `agents/compiles/build/latest/` — a folder with an `index.html` and assets
that works on any static web host (GitHub Pages, Netlify, your own server). Every earlier build is in
`agents/compiles/build/<id>/`. See [Compiling and preview](compiling-and-preview.md).

## Can the app use libraries like three.js or Tone.js?

Yes. Mention them in an action or a node type ("use three.js for the 3D scene") and the agent
installs them into the project's build tools; they are bundled into the build (no CDN at runtime).
`graphics/scene-3d` and `graphics/mesh` use three.js already.

## Can I have several apps in one project?

Yes. Any graph with an App (`output`) node can be compiled (**File → New app graph…** starts one):
open it and use **Compile this graph** in its toolbar or **Run → Compile active graph**. The **main**
graph is the one `F5` builds; change it with *Set as main graph*. Each compile is kept separately.

## Can I run several projects at once?

Yes — start `halugraph` on each folder; each gets its own ports (the editor on 4747, its previews on
4748, the next project on the free ports after that) and its own agent.
`halugraph list` shows what is running.

## Can two people work on the same project?

Not at the same time in the same folder — one halugraph and one agent per project. Use git to share
work: each person clones the repository, works and saves (commits), and you push and pull. See
[Git and history](git-and-history.md#sharing-a-project).

## Can I use my own text editor?

Yes. Graphs and node types are YAML files; edit them anywhere and halugraph reloads them. See
[File formats](file-formats.md).

## Why YAML and not a binary patch file?

So that everything is readable, diff-able in git, and editable by you *and* the agent. A graph
file reads almost like a description of the patch.

## Does it work on Windows?

Yes — natively on Windows 10 and 11, from PowerShell, Command Prompt or Git Bash. You need Git for
Windows (Claude Code and OpenCode run their commands in its Git Bash) and Python; the Agent panel writes the commands
for the shell you pick. See [Getting started › Windows](getting-started.md#windows) and the
[Windows troubleshooting](troubleshooting.md#windows).

WSL works too: run halugraph *and* Claude Code inside WSL and open the printed URL in your Windows
browser. Just keep both on the same side.

## Can I move a project between Windows, macOS and Linux?

Yes — through git (clone, push, pull) or by copying the folder. Projects are made to be portable:
line endings stay the same on every system (the project's `.gitattributes`), and halugraph refuses
names that one of them cannot store — names differing only in letter case, and names Windows reserves
such as `con` or `aux` ([more](troubleshooting.md#names-windows-refuses)). Don't sync a project with
OneDrive or Dropbox between computers; use git.

## Can I use a different agent than Claude Code?

Yes: **Codex** and **OpenCode** are built in — pick one in **Start agent**
([more](terminal-and-agents.md#claude-code-codex-or-opencode)). Beyond those three, the protocol is open — any agent that can run shell commands, follow `AGENTS.md` and
use `tools/cmd/halugraph-client` can compile graphs; start it yourself in the project folder. An agent
that supports MCP can use halugraph's MCP server instead: configure it to start
`node tools/cmd/halugraph-mcp.mjs` in the project folder (that is all the project's `.mcp.json` says).
halugraph is developed and tested mostly with Claude Code.

## How do I stop everything?

`Ctrl+C` in halugraph's terminal (or `halugraph stop <folder>`). Its built-in terminals end with it —
an agent you started with **Start agent** too. An agent in a terminal of your own notices, tells you in
its terminal and stops its loop. Your saved work is in git; start again any time with
`halugraph <folder>` and tell the agent to continue.
