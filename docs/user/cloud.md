# halugraph.com

**halugraph.com** runs halugraph for you on the internet: the same app as on your own computer, in the
browser, with nothing to install. You sign in with GitHub and get your own **workspace** — a small
private Linux computer that keeps your projects, runs your terminals and your AI agent, and builds your
apps. halugraph.com is for **invited users**: the person who runs it keeps a list of GitHub accounts
that may sign in. (A halugraph site set up for a demo or a workshop may sign you in with a login and a
password instead: see [Password sign-in (demos)](#password-sign-in-demos).)

```
 your browser                              halugraph.com
 ┌──────────────────────────┐  https   ┌───────────────────────────────────────┐
 │ dashboard                │ ───────▶ │ sign-in · dashboard · your workspace: │
 │ project pages            │          │ projects, terminals, agents, builds   │
 │ previews (only you;      │ ◀─────── │                                       │
 │  phone after signing in) │          │                                       │
 └──────────────────────────┘          └───────────────────────────────────────┘
                                                       │ Push
                                                       ▼
                                          your GitHub repository
```

Everything in the other pages of this guide works here too. This page is about what is different.

## Signing in

* Open `https://halugraph.com`: the page says what halugraph is and shows a picture of the editor. Choose
  **Sign in with GitHub** there. GitHub asks once whether halugraph may know who you are; then you land on your
  dashboard.
* A link to `https://halugraph.com` that you post or send shows a card with that picture in chat apps and social
  sites. The picture is a screenshot of the editor itself, taken again with every update of halugraph.com, so it
  always shows halugraph as it is now. Search engines are asked to leave everything else of halugraph.com — your
  dashboard, your projects — out of their results, and none of it opens without your sign-in.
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

## Password sign-in (demos)

Some halugraph sites — a demo, a workshop, a trial on a small server — are not connected to GitHub. The
person who runs one gives you a login and a password instead.

* Open the site — its front page says what halugraph is — and choose **Sign in**. The page *Sign in to
  halugraph* asks for your **Login** and **Password**; press **Sign in** and you land on your dashboard (or
  back on the page you came from). It names the only address that ever asks for your password — *halugraph
  asks for your password only on <the site's address>.* — so a published site (which anyone can make look
  like anything, [Publishing](#publishing)) cannot pass for it.
* A typo says *Wrong login or password* — the same words whether the login or the password was wrong.
  After 10 failed attempts at your login from one network (a home, an office, a workshop room) within
  10 minutes, that network cannot try your login for a while (others still can); after 100 failed
  attempts from everywhere together, nobody can for a while. The page says when to try again (*Too many
  sign-in attempts — try again in 5 min.*). More than 20 sign-ins to one login within 10 minutes are
  refused the same way.
* When the person who runs the site gives you a new password, it signs you out everywhere: every browser
  you were signed in with is signed out (within 15 seconds) — sign in again with the new one.
* Everything else works as with GitHub: your workspace, the dashboard at `https://<site>/<your login>/`,
  sessions, **Sign out**, previews, limits.
* Without GitHub there is no **New project from GitHub** and there are no push targets: Push sends a project
  to a remote you choose, with a git sign-in of your own
  ([Pushing from your workspace](#pushing-from-your-workspace-password-sign-in)). To bring a project you
  pushed before, clone it in a terminal tab into `~/projects/<name>` (for example
  `git clone https://github.com/you/night-synth.git ~/projects/night-synth`); it shows up on the dashboard.
* Password sign-in is meant for demos. Forgot your password? Ask the person who runs the site — halugraph
  cannot send you a new one.

## The dashboard

Your dashboard is `https://halugraph.com/<your GitHub login>/`. From a project, **File → Dashboard**
takes you there; **Sign out** is at its top right. It has these cards:

* **Projects** — every project with its size and its push target. **Open** opens one; **New project**
  and **New project from GitHub** start one ([Projects](#projects)). A project's **⋮** menu has
  **Rename…**, **Stop** (while it runs), **Preview link…**, **Published site…** (where your site offers
  [publishing](#publishing)), **Push target…** and **Move to trash…**. A published project shows its public
  address, and **default** marks your default site.
* **Workspace** — whether your workspace is running, since when, and its halugraph version; **Stop
  workspace** and **Restart workspace**.
* **Storage** — how much of your disk is used (project files, compiles), the trash, and **Empty
  trash**.
* **Published sites** — where your site offers publishing: your public address, how many sites you have
  published and how much they hold, your default, and sites whose project is gone
  ([Publishing](#publishing)).
* **Sessions** — where you are signed in, with **End** and **Sign out everywhere**.
* **About your data** — what the person who runs halugraph.com can see, and that there are no backups.

## Projects

* **New project** asks for a **Project name**: lower-case letters, digits and hyphens, up to 40
  characters (e.g. `night-synth`), and optionally a title and a description (what the app should
  become — the agent reads it). **Create** makes it; the project opens at
  `https://halugraph.com/<login>/night-synth/`.
* When halugraph.com offers templates, **New project** also has a **Template** choice: **Empty project** (the
  default — halugraph's starter files) or a ready-made project such as **haluworld**. A project made from a
  template is a copy of the template's repository with its whole history, but without a remote: your first
  **Push** asks where to send it (with GitHub, the push target picker). Copying takes a few seconds — the dialog
  shows the progress, and **Hide** lets it finish in the background (the Projects card shows it). If the template
  cannot be copied, the dialog says why and nothing is created; try again, or tell your administrator. A title
  you type becomes the project's title — without one it is named after its project name, like any new project. A
  description you type replaces the template's; leave it empty to keep the template's.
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
is `/home/artist`; terminal tabs open a `bash` there, and git, Node.js, npm, Python, the agents
(`claude`, `codex`, `opencode`) and Playwright with its browsers (Chromium, Firefox, WebKit) are installed.

* **Starting.** It starts when you open a project (*Starting your workspace…* — usually a few seconds,
  up to a minute the first time).
* **Idle stop.** After **30 minutes** without anything happening — no typing, no terminal output, no
  compile, no agent work — it stops, and starts again the next time you open a project. An agent
  working alone keeps it running for up to 8 hours. Stopping ends terminals and agents; your files
  stay. An open page then says **Your workspace stopped — reload to start it**. Claude Code picks up
  where it was with `claude --continue`, OpenCode with `opencode --continue`.
* **Updates.** When halugraph.com was updated, a running workspace keeps the old version until it
  restarts. The project page offers **halugraph was updated — Restart workspace** (also **File → Restart
  workspace…**, and **Restart workspace** on the dashboard): terminals and agents stop, your unsaved
  changes are saved first, and the page reloads when the workspace is back. If it is not back within
  10 minutes the page stops waiting and says *Your workspace did not come back within 10 minutes.*
  — reload the page, or look at the **Workspace** card on the dashboard.
* **Lost connection.** *Lost the connection to your workspace — reload the page* means the network or
  halugraph.com dropped the connection; reloading usually fixes it.

## Testing sites with Playwright

Your workspace has [Playwright](https://playwright.dev) with Chromium, Firefox and WebKit installed, so you
— or the agent — can test a site in real browsers without downloading any. The browsers run headless (there
is no screen) and are shared by every workspace, so they take none of your space.

* **In a project**, install the test runner at the version the browsers belong to; it finds them:

  ```bash
  npm install --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"
  npx playwright test --project=chromium --project=firefox --project=webkit
  ```

  Another version would look for browsers of its own and stop with *Executable doesn't exist* — use
  `$HALUGRAPH_PLAYWRIGHT_VERSION` (`echo $HALUGRAPH_PLAYWRIGHT_VERSION` prints it).
* **Quick checks**: `playwright --version`, and `node /usr/local/share/halugraph/playwright-check.cjs` opens a
  page in each browser and prints `playwright <browser>: ok`. The browsers themselves are in
  `$PLAYWRIGHT_BROWSERS_PATH` (`/opt/ms-playwright`), not in `~/.cache/ms-playwright`.
* **Without a test project**: `chromium` and `firefox` are on the PATH (Playwright's own browsers), for a
  quick screenshot of a page:

  ```bash
  chromium --headless --screenshot=shot.png --window-size=1280,800 http://localhost:5173/
  firefox --screenshot "$PWD/shot.png" --window-size=1280,800 http://localhost:5173/
  ```

  Firefox wants a full path for the picture (`$PWD/…`). WebKit has no command of its own; use it through
  Playwright.
* **Your site** runs in the same workspace, so tests reach it at `http://localhost:<port>`. Screenshots,
  traces and reports go into your project like any other file.
* After an update of halugraph.com the version may change: restart the workspace, then install the version
  `$HALUGRAPH_PLAYWRIGHT_VERSION` names.

## The agent in your workspace

The agent runs inside your workspace, like a terminal you own. Start it from the **Agent** panel as
usual ([Terminal and agent launcher](terminal-and-agents.md)), or open a terminal tab
(`` Ctrl+Shift+` ``) and run `claude` there yourself — the connect card (**Manual
instructions**) says ``Run this in a terminal tab (Ctrl+Shift+`)`` and shows the line to paste. For
Codex run `codex --sandbox danger-full-access`, as the launcher does: your workspace is already a
sandbox of its own, and Codex's built-in one may not work inside it. For OpenCode run `opencode`, as
locally: it has no sandbox to lose, and the project's `opencode.json` says what it may do without
asking.

The first start asks you to **sign in to your own account** — halugraph.com never provides one, and
never puts any key of its own into your workspace:

* **Claude Code** prints a sign-in link. Open it in your browser, sign in, and paste the code it shows
  back into the terminal tab.
* **Codex** needs the device-code sign-in, because its usual sign-in expects a browser on the same
  computer: run `codex login --device-auth` in a terminal tab (first allow device code login in
  ChatGPT's security settings), or `codex login --with-api-key`. The launcher reminds you while Codex is
  not signed in.
* **OpenCode** needs a model provider of yours: run `opencode auth login` in a terminal tab and pick
  it. GitHub Copilot, and ChatGPT with “ChatGPT Pro/Plus (headless)”, sign in with a device code (for
  ChatGPT, turn on device-code login in ChatGPT's settings first, as for Codex); other providers take
  an API key. A sign-in in the browser cannot work here: its page calls back to your own computer.
  Until OpenCode has a model, the launcher reminds you and starts it without the first prompt, so
  nothing goes to a model you did not choose — once you are signed in, start it again (or type the
  prompt the launcher shows). Without a model of yours, OpenCode quietly uses a free trial model of
  OpenCode Zen, whose makers say they use this time to collect feedback and improve the model.

Sign-ins are kept in your workspace (`~/.claude`, `~/.codex`, `~/.local/share/opencode`), so you do
this once.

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

## Pushing from your workspace (password sign-in)

On a site with [password sign-in](#password-sign-in-demos) there is no halugraph GitHub App. **Push** then
works as on your own computer ([Git and history › Push](git-and-history.md#push)), inside your workspace,
with a git sign-in you set up there once:

1. The first **Push** of a project asks *Where should Push send this project?*. Create an empty repository
   (on GitHub, GitLab, your own server …), paste its address — `https://github.com/you/night-synth.git` or
   `git@github.com:you/night-synth.git` — and press **Add and push**.
2. Set up your git sign-in once, in a terminal tab (`` Ctrl+Shift+` ``) — one of:
   * **A token**, for an `https://` address: create a personal access token on GitHub (Settings →
     Developer settings; best a fine-grained one for just the repositories you push to), run
     `git config --global credential.helper store`, then push once from the terminal
     (`git push origin HEAD` in the project's folder) and give your GitHub user name, and the token as the
     password. git keeps it in `~/.git-credentials`.
   * **An SSH key**, for a `git@github.com:…` address: run `ssh-keygen -t ed25519` (leave the passphrase
     empty — Push cannot type one), add the contents of `~/.ssh/id_ed25519.pub` to your GitHub account
     (Settings → SSH and GPG keys), then run `ssh -T git@github.com` once and answer `yes` to accept
     GitHub's host key.
3. Press **Push** again. As long as git cannot sign in, Push fails with a hint that says the same.

**Pull and merge**, **Push as a new branch**, **↑N** and the History panel's mark work as on your
computer. halugraph never asks for your password or token and never sees it; it stays in your workspace —
where, like everything there, the person who runs the site can technically read it
([Privacy and backups](#privacy-and-backups)). Use a token that reaches only the repositories you push to,
and revoke it when the demo is over.

## Limits and usage

| what | how much |
|---|---|
| disk | 50 GB per user (your own disk: it fills up like a full drive) |
| processor, memory | 4 cores, 6 GB of memory (no swap) |
| network speed | 100 Mbit/s into your workspace, 50 Mbit/s out of it (where your site sets a limit) |
| projects | 20, of which 4 open at the same time |
| one attachment | 50 MB |
| published sites | 10, each up to 100 MB and 5000 files (where your site offers publishing) |

The network speed counts what your workspace downloads and uploads on the internet — package installs, git,
your agent — not the editor, previews or downloads from the dashboard, which stay fast. A new limit applies
the next time your workspace starts (**Restart workspace**).

The person who runs halugraph.com can give you more. Your disk use is on the dashboard, and the project
page warns you:

* from **80 %** a banner shows how full the disk is;
* from **95 %** a warning also pops up every time you open a project;
* at **98 %** the disk counts as full: uploads, compiles, new projects and pulls are refused until you
  make room. Saving still works until the disk is completely full.

To make room: **Delete old compiles…** in the [Compiles panel](compiling-and-preview.md) (every
compile keeps a copy of the app and its `node_modules`), delete projects you no longer need, and
**Empty trash** on the dashboard.

## Previews are private

Each project's builds have their own address — on halugraph.com e.g.
`https://k3x7p2q5m4w7z6t2.halugraph.com/preview/latest/`; a halugraph site may also keep its previews
on a domain of their own, such as `<id>.halugraph-preview.com`. **Only you can open it** — in a
browser where you are signed in to halugraph — while the project runs.

* **In halugraph** the **Preview** panel shows the build in a frame that cannot take over your halugraph
  tab, and **Open in a new tab** opens the same address in a tab of its own. You are never asked for
  your password again for a preview: halugraph opens it for you with the sign-in you already have.
* **On your phone** (or any other device), sign in to halugraph there first, then open the link — copy
  it with the Preview panel's copy button (*Copy the testing URL (on your phone, sign in to halugraph
  there first)*) or from the dashboard. Not signed in yet, the link takes you to the sign-in and, once
  you are signed in, back to the build. While you stay signed in there, it never asks again.
* **Nobody else can open it.** Someone you send the link to who is not signed in to halugraph is asked
  to sign in, and gets no further without your account. Any other signed-in account — an
  administrator’s included — gets *There is no such preview.*, the same as for an address that does
  not exist. A preview link is not for sharing. To show an app to other people, publish it, where your
  halugraph site offers publishing ([Publishing](#publishing)).
* **Signing out ends it.** **Sign out**, **Sign out everywhere**, or a session that ended (it expired,
  or you were signed out by the person who runs the site) closes your previews in that browser too:
  their next page or request asks you to sign in again.
* The dashboard shows a project's link under **Preview link…** in its **⋮** menu (**Copy link**
  copies it). **Rotate link…** there gives the project a new address: the current link stops working
  at once, also in tabs that have it open, and a running project restarts, so the Preview panel uses
  the new link. Links you shared before previews became private stopped working for other people
  anyway; rotating retires the old address for good.
* A preview of a stopped workspace says *this preview is asleep — open the project to wake it*;
  previews never start a workspace on their own.
* **Search engines and link cards.** Search engines are asked to stay away from previews, and a chat app's link
  card never shows your build: the app that makes the card is not signed in to halugraph. Some apps show no card for
  a preview link at all, others a card of the notice *Open this preview from halugraph*. A preview link you posted
  publicly can still show up in search results as a bare address — **Rotate link…** retires it for good.
* **The agent** cannot open the address you see: it is not signed in to halugraph. Inside your
  workspace it tests builds at the project's own local address, `http://127.0.0.1:<port>/preview/`
  (`hosted.localPreviewBaseUrl`), which halugraph tells it with every compile. If it tries your address
  anyway it gets *Open this preview from halugraph*, which points it to `hosted.localPreviewBaseUrl`. An
  agent started before halugraph.com was updated still knows only your address, and its project has no
  such address yet: restart the workspace ([Updates](#your-workspace)).
* **Safari** works in the Preview panel where the previews share the site's own domain, as on
  halugraph.com (`https://<id>.halugraph.com`). On a site that keeps its previews on a domain of their
  own (like `<id>.halugraph-preview.com`), Safari keeps no cookies for a frame from another site, so
  the Preview panel ends at *This preview could not be opened* — **Open in a new tab** there works.
  See [Troubleshooting](troubleshooting.md#a-preview-does-not-open-halugraphcom).

## Publishing

Where your halugraph site offers it, **Publish** puts a finished build of a project on the internet, at an
address anyone can open — no sign-in, no halugraph account. halugraph copies the build out of your workspace,
so a published site stays up while your workspace sleeps, is stopped or restarts, until you unpublish it. On
halugraph.com the addresses are on `halugraph.cc`:

```
https://<your login>.halugraph.cc/<project>/    a published project
https://<your login>.halugraph.cc/              your default project — or, without one, a list of your published projects
```

* **From the project.** **Publish** in the project's toolbar (also **File → Publish…**) asks which build to
  publish — the newest successful one is preselected — and whether to **Make this my default site**. The
  status bar then shows **Published**, linking to the site.
* **From the dashboard.** **Published site…** in a project's **⋮** menu shows the address with **Copy link**
  and **Open**, the **Make this my default site** switch and **Publish latest build** — or, once the project
  is published, **Republish latest build** and **Unpublish…**. The latest build is the newest successful
  compile; your workspace starts for it if it is stopped (the Projects card shows the progress when you close
  the dialog). The dialog then says which build it published.
* **Republishing** replaces the published copy with another build. Files that did not change keep their cache
  tag, so returning visitors download only what changed.
* Publishing is yours: the agent cannot publish, and nothing is published automatically after a compile.

**Your default site.** **Make this my default site** also serves that project at the top of your address,
`https://<your login>.halugraph.cc/`; without a default, that address lists your published projects. A path at
the top that is the name of one of your published projects always opens that project: if your default has a
top-level folder or file of the same name, it is hidden there, and still works under
`/<default project>/<name>/`. The dialog warns before you publish a project that would hide part of your
default, and a published default says which of its paths are hidden.

**Builds that work published.**

* Use **relative** paths in the build (`./assets/app.js`, `assets/app.js`) — the preview needs them too. A
  build with absolute paths (`/assets/app.js`) works only as your default at `/`.
* There is no fallback to `index.html`: `/<project>/about` is *Not found* unless that file exists. Use hash
  routes (`#/about`), or one `index.html` per page.
* A `404.html` at the top of the build is that project's page for addresses that do not exist. It is shown
  at whatever address missed, so keep it self-contained (inline styles and scripts).
* Files and folders whose names start with `.` are left out (the dialog says how many). A symbolic link, a
  special file or a name a web address cannot hold stops the publish, naming the file.
* At most 100 MB and 5000 files per site, and 10 published projects (the person who runs the site can change
  these limits).
* A build that contains your private preview address is refused: *<file> contains your private preview
  address <id>.<preview domain> — publishing it would make that address public. Rotate the preview link, or
  remove the address from the build.* The project's Publish dialog then offers **Rotate preview link**, which
  gives the preview a new address (on the dashboard: **Rotate link…** under **Preview link…**); then publish
  again.

**One address for all your sites, and no cookies.** All your published projects share one origin,
`https://<your login>.halugraph.cc`, and with it what visitors' browsers keep for them (localStorage,
IndexedDB): a script in one of your published projects can read and change what the others keep. Publish only
builds you trust. Published sites keep no cookies — every page clears them — so an app keeps its data in
localStorage or IndexedDB. Other people's sites are other origins and cannot reach your sites' data.

**Who may publish.** The person who runs your halugraph site decides: everyone invited, or only the accounts
they turned it on for. When you cannot publish, **Publish** is off and says why, and so do the dashboard's
**Published sites** card and dialog:

* *Publishing isn't turned on for your account — ask the administrator.*
* *The administrator turned publishing off for your account. Your published sites are offline.*
* *You can't publish: your login “<login>” can't be a web address on halugraph.cc — <why>.* Your address is
  your login, so a login that cannot be a web address cannot publish: one that contains “_” (which a web
  address cannot hold), ends with a hyphen, has hyphens in the third and fourth places, or is reserved
  (names like `admin`, `www` or `mail`, and any login that contains `halugraph`).

**Renames.** Rename a project and its site moves with it: `/<old name>/` stops working at once and
`/<new name>/` shows the same copy, still your default if it was. Links baked into the build — its link
preview, its canonical address — keep naming the old address until you compile and publish again. When your
GitHub login changes, your address changes with it at your next sign-in, and the old address stops working.

**Unpublishing and takedowns.** **Unpublish…** takes a site down at once; your project and its builds are not
changed. Moving a project to the trash unpublishes its site too. A site whose project disappeared outside the
dashboard (renamed or deleted in a terminal) is not served but still counts toward your 10: the **Published
sites** card lists it with **Unpublish…** (it comes back by itself when a project of that name returns). The
person who runs the site can take a site down, and can **Block publishing** for an account — its sites go
offline and it cannot publish until they **Unblock** it.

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
