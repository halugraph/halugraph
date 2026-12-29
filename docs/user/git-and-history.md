# Git and history

Your project is a **git repository**. You don't need to know git to use halugraph — saving does
everything — but it means nothing you save is ever lost, and every version of your patch can be
brought back.

## Save = commit

**Save** (`Ctrl+S`, or the Save button) writes every changed graph and node type, applies pending
renames and deletes, and makes **one git commit** with all of it. The toast shows the commit's short
id (e.g. `a1b2c3d`), and so does the status bar.

* The commit message says what changed, e.g. `Save: graphs main, synth/voice; nodes ui/slider`.
* **Save with message** (`Ctrl+Shift+S`) lets you write your own: *"Add a reverb to the synth"*. Good
  messages make the history easy to read later.
* Saving when nothing changed makes no commit ("nothing new to commit").
* Files the agent changed, such as the graphs it draws while you talk, are committed with your next save, too — so you always
  decide what goes into the history. Until then the Save button has a small ring.
* [Attached files](attachments.md) (`assets/`) are committed with the graph that uses them. A file
  you attached but never saved in a graph stays out of git; **File → Clean up unused attachments…**
  removes files no graph uses in a commit of its own. Big files make the history grow — see
  [Size, git and Git LFS](attachments.md#size-git-and-git-lfs).
* **Compile** saves first, so every compile's commit is recorded in its `compile.json` (see
  [Compiling and preview](compiling-and-preview.md#where-everything-goes)).

## The History panel

Lists the latest 50 commits of the project, newest first and grouped by day: message (hover for the
whole message), author, time and short id — click the id to copy the full one. It refreshes after
every save. Commits made with git outside halugraph show up here as well.

## Undo and redo

* In a graph, **`Ctrl+Z`** / **`Ctrl+Shift+Z`** undo and redo your edits — moving nodes, wiring,
  typing an action (one step per gesture). Each graph has its own undo history, up to 200 steps.
* The node type editor has its own undo for the node type (the arrows in its header).
* Undo history lives in the open browser tab: it survives saving, but not reloading the page.
* What the **agent** changed has an **Undo** on its [card in the conversation](agent.md#how-it-changes-your-graphs).
  It takes back only that change, not what you did since.
* Undoing back to the saved version makes the document clean again (the dot disappears).

To go back **further than undo** — yesterday's version, a version before a big change — use git.

## Going back in time with git

Open a terminal in the project folder. A few commands cover almost everything:

```bash
git log --oneline                         # list the saves:  a1b2c3d Save: graphs main …
git show a1b2c3d:graphs/main.yml          # look at main.yml as it was in that save
git checkout a1b2c3d -- graphs/main.yml   # bring that version of main.yml back
git revert a1b2c3d                        # undo everything one save did, as a new commit
```

halugraph notices the files changing and reloads them (if you have unsaved edits in the same graph
it asks first — see [File formats](file-formats.md#editing-files-by-hand)). After `git checkout … -- <file>` the old version is on disk but not yet committed —
**Save** in halugraph commits it.

Prefer not to touch the terminal? Ask the agent in the Agent panel: *"Show me what changed in main
since yesterday"* or *"Bring back the synth graph from the save before the reverb"*. It can read the
git history (it will not commit — you save).

## What is in git and what is not

Committed: `.hlg`, `graphs/`, `nodes/`, `AGENTS.md`, `process/`, `tools/`, the agent's memory and
notes, your conversation with the agent if you store it (`agents/conversation/`, see
[What is stored](agent.md#what-is-stored)), and each compile's snapshot, plan and generated source code (`agents/compiles/<id>/`).

Not committed (listed in `.gitignore`): `node_modules/`, the built apps (`agents/compiles/build/`),
the agent's scratch folder (`agents/tmp/`), and the running server's files (`util/*.sock`,
`util/instance.json`). Builds can always be made again from the committed source.

Line endings: the project's `.gitattributes` keeps every text file with Unix line endings (LF) on
every system — also on Windows, whatever git's `core.autocrlf` says — except the Windows batch files
(`*.cmd`), and never touches attached files. So a project saved on Windows and opened on a Mac (or the
other way round) shows no changes it did not have.

## Existing repositories

* A new folder becomes its own repository with a first commit `halugraph: initialize project`.
* A project created **inside** another repository (for example in a folder of a bigger project) does
  not get a repository of its own: saves commit only the project folder in the enclosing repository,
  and the History panel shows only commits touching it.
* A project at the top of an existing repository simply commits there.
* Your git identity (`user.name`, `user.email`) is used for commits; when none is configured,
  halugraph commits as `halugraph <halugraph@localhost>`.
* git hooks and commit signing you configured are respected — a failing hook makes the save fail
  with the hook's message (your files are written, only the commit is missing).

## Push

**Push** sends your saved commits to a git remote — GitHub, GitLab, a server of your own — so your work
is safe somewhere else and others can clone it. It is the button next to **Save** in the toolbar, also
**File → Push** and *Push* in the command palette (`Ctrl+Shift+P`).

```
 your project (git)               the remote (GitHub …)
 ┌──────────────────┐   Push    ┌──────────────────┐
 │ save, save, save │ ────────▶ │ the same commits │
 │                  │ ◀──────── │                  │
 └──────────────────┘   Pull    └──────────────────┘
```

* **The first push** of a project usually has no remote yet. halugraph asks *Where should Push send this
  project?* — create an empty repository first (on GitHub: **New repository**, without a README), copy
  its address, paste it and choose **Add and push**. Addresses look like
  `https://github.com/you/night-synth.git` or `git@github.com:you/night-synth.git`; `ssh://…`,
  `file://…` and folder paths work too. An `http://` address works with a warning (your project travels
  unencrypted); `ext::…`, `fd::…` and anything starting with `-` are refused. halugraph adds the remote
  as `origin`.
* Push uses **your own git sign-in**: the credential manager that comes with Git on Windows and macOS,
  or your SSH key. halugraph never asks for a password. When git cannot sign in, the message says so
  and how to fix it — sign in once by running `git push` in a terminal, or set up an SSH key.
* Only **saved** commits are pushed. With unsaved changes Push asks first: **Save and push** or **Push
  saved commits**. Files changed on disk but not committed (the agent's edits since your last save, say)
  are named: *3 changed files are not committed and are not pushed.* — save to include them. After you talked to the
  agent it may say *1 changed file is not committed*: the newest stored messages. Your next save commits them.
* **Push the conversation too?** When the project holds your [stored conversation](agent.md#what-is-stored), Push asks once
  per destination, because everyone who can read the remote can read it. It asks also when you deleted the messages but
  earlier commits of this branch still hold them. Messages in files git ignores are not pushed. A `git push` in a terminal does not ask.
* While git works a note shows its progress, then the result, e.g. *Pushed main to origin (a1b2c3d →
  e4f5a6b).*
* The status bar shows **↑2** while two saved commits are not pushed yet — click it to push. The
  **History** panel marks the commit of your last push with **PUSHED**.
* Push is greyed out when it cannot work at all: git is not installed, the project is not a git
  repository, or nothing was saved yet (hover the button to see which).

### When the remote has new commits

If the remote got commits you do not have — someone else pushed, or you did from another computer —
it refuses your push. halugraph **never force-pushes**, so nothing on the remote is lost. The note
offers two ways on:

* **Pull and merge** merges the remote's commits into your project, then offers **Push** again. Your
  changes must be saved first. A merge with conflicts is undone right away — your files stay exactly
  as they were; merge by hand in a terminal (`git pull`) or ask the agent to help.
* **Push as a new branch** pushes your work to a new branch named after the time, e.g.
  `halugraph/20261001-1430`, and leaves the remote's branch alone — merge it later on GitHub.

**Pull and merge** is also a command of its own in the palette, for getting other people's commits
without pushing.

### A project inside a bigger repository

When your project sits inside another git repository (see [Existing repositories](#existing-repositories)),
Push sends that whole repository's branch, not only the project folder. halugraph warns before the
first push each time you open the project.

On halugraph.com Push goes to the GitHub repository you picked for the project instead — see
[halugraph.com › Push targets](cloud.md#push-targets-and-the-github-app).

## Sharing a project

It is an ordinary git repository, so share it like one — with **Push** (above), or by hand to GitHub,
GitLab or a USB stick:

```bash
git remote add origin git@github.com:you/night-synth.git
git push -u origin main
```

Whoever clones it — on Linux, macOS or Windows — runs `halugraph <folder>` and their own agent. Built apps are not in the
repository; compile once (`F5`) to get one. A build folder (`agents/compiles/build/latest/`) is a
static website: copy it to any web host to publish your app.
