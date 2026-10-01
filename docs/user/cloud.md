# halugraph.com

**halugraph.com** runs halugraph for you on the internet: the same app as on your own computer, in the
browser, with nothing to install. You sign in with GitHub and get your own **workspace** — a small
private Linux computer that keeps your projects, runs your terminals and your AI agent, and builds your
apps. halugraph.com is for **invited users**: the person who runs it keeps a list of GitHub accounts
that may sign in.

```
 your browser                       halugraph.com
 ┌───────────────────┐  https   ┌───────────────────────────────────────┐
 │ dashboard         │ ───────▶ │ sign-in · dashboard · your workspace: │
 │ project pages     │          │ projects, terminals, agents, builds   │
 │ previews (phone!) │ ◀─────── │                                       │
 └───────────────────┘          └───────────────────────────────────────┘
                                                │ Push
                                                ▼
                                   your GitHub repository
```

Everything in the other pages of this guide works here too. This page is about what is different.

## Signing in

* Open `https://halugraph.com` and choose **Sign in with GitHub**. GitHub asks once whether halugraph
  may know who you are; then you land on your dashboard.
* Only accounts on the invitation list get in — anyone else sees a page saying so. Signing in does not
  give halugraph access to your repositories; that is a separate step for each project (see
  [Push targets](#push-targets-and-the-github-app)).
* You stay signed in for up to 14 days (72 hours without using it signs you out). **Sign out** is at
  the top right of the dashboard; it also clears what this browser remembered about your projects
  (layouts, unsent messages). The dashboard's **Sessions** card lists the browsers you are signed in
  with (address, country, when last used): **End** signs one of them out, **Sign out everywhere** all
  of them — this one too.
* When you are signed out while a project is open (it expired, or you signed out in another tab), the
  page says **You were signed out** and stops talking to your workspace: **Start agent**, **Push**,
  new terminal tabs and **Restart workspace** are off until you reload. **Sign in again** brings you
  back. Changes you have not saved cannot be saved until then — keep the tab open, sign in again in
  another tab, then come back and save if you can't afford to lose them.
* The page asks halugraph.com itself before it says **You were signed out** or **Your access was
  removed**, and **Sign in again** and **File → Dashboard** always go to halugraph.com's own sign-in
  page and your dashboard — whatever runs in your workspace cannot change where they lead.

## The dashboard

Your dashboard is `https://halugraph.com/<your GitHub login>/`. From a project, **File → Dashboard**
takes you there; **Sign out** is at its top right. It has these cards:

* **Projects** — every project with its size and its push target. **Open** opens one; **New project**
  and **New project from GitHub** start one ([Projects](#projects)). A project's **⋮** menu has
  **Rename…**, **Stop** (while it runs), **Preview link…**, **Push target…** and **Move to trash…**.
* **Workspace** — whether your workspace is running, since when, and its halugraph version; **Stop
  workspace** and **Restart workspace**.
* **Storage** — how much of your disk is used (project files, compiles), the trash, and **Empty
  trash**.
* **Sessions** — where you are signed in, with **End** and **Sign out everywhere**.
* **About your data** — what the person who runs halugraph.com can see, and that there are no backups.

## Projects

* **New project** asks for a **Project name**: lower-case letters, digits and hyphens, up to 40
  characters (e.g. `night-synth`), and optionally a title and a description (what the app should
  become — the agent reads it). **Create** makes it; the project opens at
  `https://halugraph.com/<login>/night-synth/`.
* **New project from GitHub** brings back a project you pushed before: it lists the repositories the
  halugraph app is installed on ([Push targets](#push-targets-and-the-github-app)); pick one that is a
  halugraph project (it has a `.hlg` file at the top), check the name and press **Import**. Its
  default branch is copied into your workspace, and the repository becomes the project's push target.
* **Rename…** gives a project a new name — and a new address: open pages of it stop working.
* **Move to trash…** asks you to type the project's name. A project in the trash is kept for 7 days
  (or until **Empty trash** on the **Storage** card).
* In your workspace a project is the folder `~/projects/<name>`. A project you make in a terminal tab
  (`halugraph init ~/projects/my-idea`) shows up on the dashboard too.
* Up to 20 projects, of which 4 can be open (running) at the same time; opening a fifth closes the one
  you used least recently (or, when all four are busy, asks which one to close).

## Your workspace

Your workspace is yours alone: no other user can see your files, terminals or builds. Its home folder
is `/home/artist`; terminal tabs open a `bash` there, and git, Node.js, npm, Python and both agents
(`claude`, `codex`) are installed.

* **Starting.** It starts when you open a project (*Starting your workspace…* — usually a few seconds,
  up to a minute the first time).
* **Idle stop.** After **30 minutes** without anything happening — no typing, no terminal output, no
  compile, no agent work — it stops, and starts again the next time you open a project. An agent
  working alone keeps it running for up to 8 hours. Stopping ends terminals and agents; your files
  stay. An open page then says **Your workspace stopped — reload to start it**. Claude Code picks up
  where it was with `claude --continue`.
* **Updates.** When halugraph.com was updated, a running workspace keeps the old version until it
  restarts. The project page offers **halugraph was updated — Restart workspace** (also **File → Restart
  workspace…**, and **Restart workspace** on the dashboard): terminals and agents stop, your unsaved
  changes are saved first, and the page reloads when the workspace is back. If it is not back within
  10 minutes the page stops waiting and says *Your workspace did not come back within 10 minutes.*
  — reload the page, or look at the **Workspace** card on the dashboard.
* **Lost connection.** *Lost the connection to your workspace — reload the page* means the network or
  halugraph.com dropped the connection; reloading usually fixes it.

## The agent in your workspace

The agent runs inside your workspace, like a terminal you own. Start it from the **Agent** panel as
usual ([Terminal and agent launcher](terminal-and-agents.md)), or open a terminal tab
(`` Ctrl+Shift+` ``) and run `claude` there yourself — the connect card (**Manual
instructions**) says ``Run this in a terminal tab (Ctrl+Shift+`)`` and shows the line to paste. For
Codex run `codex --sandbox danger-full-access`, as the launcher does: your workspace is already a
sandbox of its own, and Codex's built-in one may not work inside it.

The first start asks you to **sign in to your own account** — halugraph.com never provides one, and
never puts any key of its own into your workspace:

* **Claude Code** prints a sign-in link. Open it in your browser, sign in, and paste the code it shows
  back into the terminal tab.
* **Codex** needs the device-code sign-in, because its usual sign-in expects a browser on the same
  computer: run `codex login --device-auth` in a terminal tab (first allow device code login in
  ChatGPT's security settings), or `codex login --with-api-key`. The launcher reminds you while Codex is
  not signed in.

Sign-ins are kept in your workspace (`~/.claude`, `~/.codex`), so you do this once.

## Push targets and the GitHub App

On halugraph.com, **Push** sends a project to **one GitHub repository** you choose for it — its push
target. halugraph pushes through the **halugraph GitHub App**, which you allow onto exactly the
repositories you want. On the dashboard, choose **Connect a repository** next to the project (or
**Push target…** in its **⋮** menu). The picker has three steps:

1. **Create an empty repository on GitHub** — **Create on GitHub** opens GitHub's *New repository*
   page with the project's name filled in (private is fine). Leave it empty.
2. **Install the halugraph app on it** — **Install the app**, choose **Only select repositories** and
   pick that one.
3. **Pick it below and press Connect** — back in the picker (**Refresh list** when it is not there
   yet), choose the repository and press **Connect**.

A project with a push target shows its repository; **Push target…** then offers **Change repository**
and **Disconnect**.

Then **Push** works as described in [Git and history › Push](git-and-history.md#push): progress, then
the result; **↑N** in the status bar; a rejected push offers **Pull and merge** or **Push as a new
branch**; never a force push.

* Push on a project without a target opens the dashboard's target picker in a new tab. Connect a
  repository there, come back to the project's tab and press **Push** again — no reload needed (the
  same after **Authorize on GitHub**).
* GitHub's permission for halugraph lasts 8 hours after you signed in (and ends when halugraph.com
  restarts). When it ran out, Push says so and offers **Authorize on GitHub** — one click, then press
  Push again. The target picker and **New project from GitHub** offer the same button, and bring you
  back to where you were.
* halugraph never creates, deletes or administers repositories, and it can reach only the repositories
  you installed the app on. Your workspace never sees a GitHub token: each push runs in a separate,
  short-lived helper that gets a token for that one repository, uses it and throws it away.
* Removed the app from the repository, or lost your write access? Push asks you to reconnect the
  repository on the dashboard.

## Limits and usage

| what | how much |
|---|---|
| disk | 50 GB per user (your own disk: it fills up like a full drive) |
| processor, memory | 4 cores, 6 GB of memory (no swap) |
| projects | 20, of which 4 open at the same time |
| one attachment | 50 MB |

The person who runs halugraph.com can give you more. Your disk use is on the dashboard, and the project
page warns you:

* from **80 %** a banner shows how full the disk is;
* from **95 %** a warning also pops up every time you open a project;
* at **98 %** the disk counts as full: uploads, compiles, new projects and pulls are refused until you
  make room. Saving still works until the disk is completely full.

To make room: **Delete old compiles…** in the [Compiles panel](compiling-and-preview.md) (every
compile keeps a copy of the app and its `node_modules`), delete projects you no longer need, and
**Empty trash** on the dashboard.

## Previews are capability links

Each project's builds have their own address, e.g.
`https://k3x7p2q5m4w7z6t2.halugraph-preview.com/preview/latest/` — a separate site, so a generated app
can never touch your halugraph.com account. **Whoever has the link can open the builds** while the
project runs: handy for trying an app on your phone, or showing it to a friend.

* Share a preview link only with people who may see that project. It shows that one project only.
* The dashboard shows a project's link under **Preview link…** in its **⋮** menu (**Copy link**
  copies it). When a link went too far, **Rotate link…** there gives the project a new one: old links
  stop working at once.
* A preview of a stopped workspace says *this preview is asleep — open the project to wake it*;
  previews never start a workspace on their own.
* Inside halugraph the **Preview** panel shows the build in a frame that cannot take over your
  halugraph tab.

## Privacy and backups

* **The person who runs halugraph.com can read your workspace** — your files, your projects, your
  agents' sign-ins. Do not keep anything there you would not show them.
* Administrators can see your disk use and stop your workspace, but halugraph gives them no way to open
  your projects, terminals or files from the app.
* **halugraph.com keeps no backups — Push is your backup.** Push your projects to GitHub regularly; a
  project that only lives in your workspace is lost if the disk is.
* When your invitation is withdrawn the page says **Your access was removed**: your workspace stops,
  your data stays.

Questions about your access, limits or data go to the person who invited you. Problems with the app
itself: [Troubleshooting](troubleshooting.md).
