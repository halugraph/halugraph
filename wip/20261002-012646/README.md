# halugraph wip build 20261002-012646 — M7 — Push, and cloud mode (halugraph.com)

Built from commit `e60894f` on 2026-10-01T22:26:47.090Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8 (Windows: Git for Windows and Python from python.org — `py` or
`python` on PATH). No `npm install` needed — the server is a single bundled file.

```bash
node wip/20261002-012646/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Windows — Command Prompt (cmd.exe):

```bat
wip\20261002-012646\halugraph\bin\halugraph.cmd "%USERPROFILE%\halugraph-test\my-project"
```

PowerShell (`%USERPROFILE%` means nothing there); in Git Bash use the `node …` line above:

```powershell
wip\20261002-012646\halugraph\bin\halugraph.cmd "$env:USERPROFILE\halugraph-test\my-project"
```

Then open the printed URL. To attach the AI compiler, click **Start agent** (Agent panel or status bar):
it opens a terminal tab inside halugraph running Claude Code or Codex (whichever is installed; the
terminal works without extra installs on Windows, macOS and Linux). Or start it yourself in another
terminal (the server prints the exact line for the shell you started it from — on Windows e.g.
`cd /d "<project>" && claude` in cmd.exe or `Set-Location -LiteralPath '<project>'; claude` in PowerShell):

```bash
cd ~/halugraph-test/my-project && claude      # or: codex
> Read AGENTS.md and strictly follow it.
```

Codex asks once whether to trust the project folder: answer yes (its settings in `.codex/` let it reach
halugraph).

Stop it with Ctrl+C (Windows: Ctrl+C or Ctrl+Break) or `halugraph stop <project>`.

## What's in this build

## M7 — Push, and cloud mode (halugraph.com), tried on this machine

Two things are new:

1. **Push** in every project (toolbar button, File menu, `git.push` / `git.pull` in the palette). It pushes
   with your own git credentials; with no remote it asks for one (a GitHub URL, or the path of a bare
   repository for a quick try). A rejected push offers **Pull and merge** or **Push as a new branch**; nothing
   is ever force-pushed. `↑N` in the status bar shows commits not yet pushed; the History panel marks the last
   pushed commit.
2. **Cloud mode** — `halugraph-cloud`: halugraph as one service for many artists (GitHub sign-in, an allow
   list, an isolated workspace per artist, the same UI under `/<login>/<project>/`, a dashboard, previews on
   their own domain, push through a GitHub App). Its real deployment on ornio (Docker, disk images, firewall,
   Cloudflare, the real GitHub) has **not** happened yet: this build runs it with the development backend —
   plain processes, a fake GitHub, no Docker, no root, **no isolation** — so it is for trying the product,
   not for real users.

### Try Push (local mode)

```sh
node wip/20261002-012646/halugraph/bin/halugraph.js ~/halugraph-push-test
git init --bare /tmp/push-target.git      # a stand-in for GitHub
```

Open the project, change something, press **Push**, give `/tmp/push-target.git` as the remote. Then push
again (up to date), make a commit in a clone of `/tmp/push-target.git` and push it, and push from halugraph
once more (rejected → Pull and merge).

### Try cloud mode

```sh
node wip/20261002-012646/halugraph/bin/halugraph-cloud.js dev --port 8780
```

It prints the address; open **http://hlg.localhost:8780/** in Chrome or Edge (they resolve `*.localhost` by
themselves; from Windows the WSL port is forwarded). Then:

- **Sign in with GitHub** → the fake GitHub shows two accounts: **alice** (admin) and **bob**.
- On the dashboard: **New project**, open it — the usual UI, now at `/alice/<project>/`, with terminals, the
  agent launcher (sign in to Claude Code / Codex inside the terminal as usual), compile, preview (on
  `http://<id>.hlgpv.localhost:8780/`, a different site).
- **Push** from the project: the dashboard's target picker offers the fake repositories
  `alice/synth-sketches` and `alice/drum-machine` (bob has `bob/first-app`). **New project from GitHub**
  imports a repository that holds a halugraph project (push one there first).
- Open a second browser profile as **bob**: he cannot see alice's projects (404).
- As alice, `/_/admin/` shows users, workspaces and the audit log — but never anyone's project.
- Leave a project alone and its workspace stops after 30 minutes; the next visit says "Starting your
  workspace…".

Ctrl+C stops everything `dev` started. `--data-dir <folder>` keeps the data between runs (default: a
temporary folder).

### Not in this build

- The ornio deployment: the runbook is `halugraph/deploy/ornio/README.md`; every root-level step is listed for
  your approval. Before it you would create a GitHub App, a preview domain (recommended:
  a second registrable domain), DNS records and Cloudflare certificates.
- The workspace image's version pins (`deploy/workspace/versions.env`) are still `UNSET`.
- Backups ("Push is your backup").
