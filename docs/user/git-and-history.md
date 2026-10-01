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
* Files the agent changed on your request are committed with your next save, too — so you always
  decide what goes into the history.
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
notes, and each compile's snapshot, plan and generated source code (`agents/compiles/<id>/`).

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

## Sharing a project

It is an ordinary git repository, so share it like one — push it to GitHub, GitLab or a USB stick:

```bash
git remote add origin git@github.com:you/night-synth.git
git push -u origin main
```

Whoever clones it — on Linux, macOS or Windows — runs `halugraph <folder>` and their own agent. Built apps are not in the
repository; compile once (`F5`) to get one. A build folder (`agents/compiles/build/latest/`) is a
static website: copy it to any web host to publish your app.
