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
* The front page stays the front page when you are signed in — `https://halugraph.com` never jumps to your dashboard.
  **Sign in with GitHub** there then takes you straight to your dashboard (`https://halugraph.com/<your login>/`),
  without asking GitHub again. Someone else at a browser where you are signed in chooses **Sign out** on your
  dashboard first.
* The same page starts with **Run it on your computer**: **Download for Windows**, and the one line to paste into a
  terminal on macOS (a preview there) and Linux — halugraph on your own computer, without halugraph.com
  ([Download](getting-started.md#download)). Then comes *or*, then the sign-in link. **All downloads and
  checksums** (`https://halugraph.com/_/download`) lists every file with its size and SHA-256, what halugraph needs,
  how updates work and how to uninstall.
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

## Create an account

Some halugraph sites let you make your own account with a **CD-Key**: 25 characters in five groups, like *BCDFG-HJKMN-…*. The
person who runs the site gives you one. Each key makes one account.

* On the site's front page choose **Sign up**, next to *Have a CD-Key?* (the sign-in page has the link too). When there is no
  such link, the site has no sign-up, or it is closed (*Sign-up is closed right now.*).
* **CD-Key**: type or paste it. Capital or small letters, with or without the dashes: the page puts them in.
* **Login name**: 3 to 30 lower-case letters, digits and hyphens. It is part of your web address, so you cannot change it
  later. *That login name is not available* also comes when a name looks too much like someone else's.
* **Password**: at least 10 characters. **Show** lets you read what you typed.
* **Create account** signs you in and opens your dashboard. The page says how much space you get.
* **Keep your password safe.** The site does not ask for an e-mail address, so only the person who runs it can give you a
  new one. To change it yourself, use the **Password** card on your dashboard.
* *This CD-Key has already been used*: if it was you, choose **Sign in**. If it was not, ask the person who gave it to you.
* Any other problem leaves your key unused: the page says what to change, or when to try again.

From then on you sign in as described next.

## Password sign-in (demos)

Some halugraph sites — a demo, a workshop, a trial on a small server — are not connected to GitHub. The
person who runs one gives you a login and a password instead, or a [CD-Key](#create-an-account).

* Open the site — its front page says what halugraph is — and choose **Sign in**. The page *Sign in to
  halugraph* asks for your **Login** and **Password** — nothing else (halugraph for your own computer is on the front
  page); press **Sign in** and you land on your dashboard (or back on the page you came from). The sign-in page names
  the only address that ever asks for your password — *halugraph asks for your password only on <the site's
  address>.* — so a published site (which anyone can make look like anything, [Publishing](#publishing)) cannot pass
  for it.
* When you are already signed in, **Sign in** on the front page takes you straight to your dashboard, without the
  form.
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
  [publishing](#publishing)), **Download .zip…** ([Download .zip](#download-zip)), **Push target…** and
  **Move to trash…**. A published project shows its public address, and **default** marks your default site.
* **Workspace** — whether your workspace is running, since when, and its halugraph version; **Stop
  workspace** and **Restart workspace**. Where the site offers downloads, **Run halugraph on your computer** leads
  to them (`/_/download`).
* **Storage** — how much of your disk is used (project files, compiles), the trash, and **Empty
  trash**.
* **halugraph AI** — where your site offers it: how much of today's [halugraph AI](#halugraph-ai) budget you used, and
  when it resets.
* **Published sites** — where your site offers publishing: your public address, how many sites you have
  published and how much they hold, your default, and sites whose project is gone
  ([Publishing](#publishing)).
* **Password** — only when you made your account with a CD-Key: type your **Current password** and a **New password** (at
  least 10 characters), then **Change password**. You stay signed in here; your other browsers are signed out.
* **Connected assistants** — where your site offers it: the assistants, such as Claude, that may see your projects, the address to give to one, and
  **Disconnect** ([Your own assistant](#your-own-assistant)).
* **Sessions** — where you are signed in, with **End** and **Sign out everywhere**. Both also disconnect assistants; the page says which.
* **Settings** — the **Phone layout** ([On a phone](#on-a-phone)).
* **About your data** — what the person who runs halugraph.com can see, and that there are no backups:
  Push or Download .zip is your backup.

### On a phone

On a phone the dashboard has one screen for each part, with a bar at the bottom: **Projects**, **Workspace**,
**Publishing** (where your site offers it) and **Settings**. Tap a project to open it. **New project** is at the bottom
right, and **⋮** opens the project's menu from the bottom edge. Your phone's Back closes a menu or a dialog, then
returns to **Projects**. **Sign out** and your password are under **Settings**.

**Settings → Phone layout** chooses when you get this layout:

* **Automatic** — on a phone, and when the window is narrow. This is the default.
* **Always** — also on a computer or a tablet.
* **Never** — always the computer's layout.

The choice counts for this browser only, for the dashboard and for the [editor of your projects](editor.md#on-a-phone). You find it under
**Settings** in both layouts, so you can always change it back. With **Never** on a phone, the phone button at the top of the dashboard leads there.

In the phone layout the page does not zoom. Switch on **Allow zoom** in the same place to zoom with two fingers. Your phone's own text size
counts either way.

## Projects

* **New project** asks for a **Project name**: lower-case letters, digits and hyphens, up to 40
  characters (e.g. `night-synth`), and optionally a title and a description (what the app should
  become — the agent reads it). **Create** makes it; the project opens at
  `https://halugraph.com/<login>/night-synth/`, an empty one as [one chat](editor.md#simple-view) with a short guide.
* **New project** asks what to **Start from**: **Empty project** (the default — halugraph's starter files), the
  ready-made projects halugraph.com offers as templates, such as **haluworld**, or **Upload a .zip**
  ([New project from a .zip](#new-project-from-a-zip)). A project made from a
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

### Download .zip

A project's **⋮ → Download .zip…** on the dashboard, and **File → Download project as .zip…** on the project
page, save the project on your computer as `<name>-<yyyymmdd>-<hhmm>.zip` (the time in UTC), with one folder
inside named the same.

* On the project page, unsaved changes come first: *You have unsaved changes. The .zip holds what is saved.* —
  **Download saved files** or **Save and download**.
* The dialog counts the files first (*Counting files…* — on the dashboard *Starting your workspace…* while your
  workspace is stopped), then says what the `.zip` holds: *The .zip holds your project's files except what git
  ignores (node_modules, builds, runtime files).* — and how many files and how much, before compression. If you
  [store the conversation](agent.md#what-is-stored) with the agent in the project, the `.zip` holds it too, except
  files git ignores. The history can also hold messages you deleted.
* **Include history (.git)** is on by default: *Every commit, branch and tag — also commits you undid (amend,
  reset). The .zip is a complete git repository, without hooks and with only its remotes and branch settings
  (passwords and tokens in remote addresses are removed).* Nothing your workspace wrote into `.git` — hooks,
  other git settings, an unfinished rebase — comes along, so nothing from it runs on your computer when you use
  git there. When a project has no history of its own (or it lives inside a larger repository) the box is off,
  and the dialog says why. An undo log of branch moves (reflog) that is very large is left out; commits,
  branches and tags stay complete.
* **Left out, and listed:** a git repository inside the project (*a git repository of its own — push it
  separately*), pipes and devices (*not a regular file*), and names that cannot be unpacked safely on other
  systems. Names Windows cannot store (such as `a:b` or `con.txt`) are in the `.zip`; the dialog counts them,
  because Windows skips or refuses them.
* **Agent files:** when the project's agent files differ from halugraph's own, the dialog names them — they
  decide what an agent may run without asking, on your computer too once you trust the unpacked folder
  ([The agent in your workspace](#the-agent-in-your-workspace)).
* **Download** starts an ordinary browser download: the browser shows its progress and saves the file.
  A download holds at most 2 GB and 200 000 files (without history it may fit). You can start 20 downloads an
  hour and download 10 GB a day, counted as the bytes arrive: a download that runs out of the day's amount
  stops, and the browser reports it as failed. A download must also keep moving — at least 32 MB every 10
  minutes (about 56 KB/s) — or it stops too
  ([A download or an upload fails](troubleshooting.md#a-download-or-an-upload-fails-halugraphcom)).
* **On Windows:** *To unpack it on Windows, extract it into a short folder such as C:\p — Windows refuses paths
  over 260 characters.* Unpack it with Explorer's **Extract all** (right-click the `.zip`) or 7-Zip: `tar -xf` in a
  terminal skips names with letters your Windows code page lacks (Chinese, emoji …). Before you open it with
  halugraph, run `git config core.fileMode false` in the unpacked folder (the repository was made on Linux).

To open it on your computer, unpack it and run `halugraph <folder>`; to bring it back to halugraph.com, upload it
([New project from a .zip](#new-project-from-a-zip)).

### New project from a .zip

**New project → Start from → Upload a .zip** makes a new project from a `.zip` on your computer: one you saved
with **Download .zip…**, or any `.zip` with a `.hlg` file at its top (or in its one folder, as GitHub's *Download
ZIP* makes it). Nothing is uploaded into an existing project.

* Choose **Upload a .zip**, then **Choose .zip…**. An empty **Project name** is filled from the file's name
  (`my-synth-20261002-1200.zip` → `my-synth`, or `my-synth-2` when that name is taken). Leave the title and the
  description empty to keep the `.zip`'s.
* **Create** shows the steps in the dialog: *Starting your workspace…*, *Uploading <file>… 42 %*, *Unpacking
  and checking <file>…*. Keep the page open until the upload is done: **Hide** waits for it (*Hide when the
  upload is done*); after that the Projects card follows the rest. If something is wrong the dialog says why,
  nothing is created, and **Create** tries again with the same file.
* A `.zip` can be at most **95 MB** (a larger one is refused before it is sent) and must arrive within 15
  minutes; it may hold 50 000 files and folders and unpack to 1 GB. Leave out `node_modules`, builds and other
  generated folders — **Download .zip…** does. Larger projects: push them to GitHub and use **New project from
  GitHub**.
* **What comes along:** the files with their exec bits, symbolic links that stay inside the project, and — when
  the `.zip` holds the `.git` folder — the history: commits, branches, tags and your uncommitted changes (staged
  ones come back unstaged). **What does not:** files the `.zip`'s own `.gitignore` ignores and anything under
  `node_modules` (reinstall dependencies with npm), the remote and every other setting of `.git/config`, hooks,
  reflogs, remote-tracking branches and notes, file times. The new project has no remote: the first **Push** asks
  where to send it.
* halugraph checks the whole `.zip` before it writes a file: a damaged or password-protected `.zip`, a path that
  leaves its folder, a symbolic link that points outside the project, a `.git` folder inside the project, or a
  history it cannot use is refused. Names that differ only in letter case, or that Windows cannot store, are
  kept; the dialog lists them as warnings when it is done (**Open** · **Close**). Hidden after the upload, the
  Projects card keeps them at its top until you close them.
* **Upload only a .zip you trust.** Its scripts and agent settings run when you or your agent use it. halugraph
  compares its agent files — `.claude/`, `.codex/`, `.opencode/`, `CLAUDE.md`, `AGENTS.md`, `opencode.json`,
  `.mcp.json`, `process/` and `tools/` — with its own; when they differ, the dialog ends with a warning that
  names them, and the **Agent** panel shows a note until you press **Hide this note**
  ([The agent in your workspace](#the-agent-in-your-workspace)). That check is only a hint: a `.zip` whose agent
  files all match can still run code — through `agents/compiles/package.json` (the manual has the agent run
  `npm install`), an `.npmrc`, the project's own scripts, or instructions hidden in its graphs.

## Your workspace

Your workspace is yours alone: no other user can see your files, terminals or builds. Its home folder
is `/home/artist`; terminal tabs open a `bash` there, and git, Node.js, npm, Python, the agents
(`claude`, `codex`, `opencode`) and Playwright with its browsers (Chromium, Firefox, WebKit) are installed.
A new workspace's home starts with Ubuntu's usual `.bashrc`, `.profile` and `.bash_logout`; an older workspace's
home is left as it was. As on any Linux, bash keeps the commands you type in `~/.bash_history`, where the agents in
your workspace can read them too: don't type a secret on a command line (in a new workspace, whose `.bashrc` says
so, a command that starts with a space is not kept).

* **Starting.** It starts when you open a project (*Starting your workspace…* — usually a few seconds,
  up to a minute the first time).
* **Idle stop.** After **30 minutes** without anything happening — no typing, no terminal output, no
  compile, no agent work — it stops, and starts again the next time you open a project. An agent
  working alone keeps it running for up to 8 hours. Stopping ends terminals and agents; your files
  stay. An open page then says **Your workspace stopped — reload to start it**. Claude Code picks up
  where it was with `claude --continue`, OpenCode with `/tmp/halugraph-ai/opencode --continue` if you used
  halugraph AI (where your site also has a model outside Google, [name the model](#halugraph-ai)), else `opencode --continue` (with your own AI — without a model of your own, that is
  OpenCode Zen's free trial model).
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

The first start asks you to sign in. For Claude Code and Codex, sign in to your own account — halugraph.com never puts
a model provider's key into your workspace. For OpenCode you can also use **halugraph AI**
([below](#halugraph-ai)), or your own provider:

* **Claude Code** prints a sign-in link. Open it in your browser, sign in, and paste the code it shows
  back into the terminal tab.
* **Codex** needs the device-code sign-in, because its usual sign-in expects a browser on the same
  computer: run `codex login --device-auth` in a terminal tab (first allow device code login in
  ChatGPT's security settings), or `codex login --with-api-key`. The launcher reminds you while Codex is
  not signed in.
* **OpenCode** with your own AI needs a model provider of yours: run `opencode auth login` in a terminal
  tab and pick it. GitHub Copilot, and ChatGPT with “ChatGPT Pro/Plus (headless)”, sign in with a device code (for
  ChatGPT, turn on device-code login in ChatGPT's settings first, as for Codex); other providers take
  an API key. A sign-in in the browser cannot work here: its page calls back to your own computer.
  Until OpenCode has a model, the launcher reminds you and starts it without the first prompt, so
  nothing goes to a model you did not choose — once you are signed in, start it again (or type the
  prompt the launcher shows). Without a model of yours, OpenCode quietly uses a free trial model of
  OpenCode Zen, whose makers say they use this time to collect feedback and improve the model.

All of this works from a phone too: choose with a swipe and **Enter**, tap the sign-in link, copy the code, come back and press
**Paste**, then **Enter**. See [On a phone or tablet](terminal-and-agents.md#on-a-phone-or-tablet).

Sign-ins are kept in your workspace (`~/.claude`, `~/.codex`, `~/.local/share/opencode`), so you do
this once.

### Plugins and skills in your workspace

The project's two Claude Code plugins ([Skills and plugins](agent.md#skills-and-plugins)) are built into your
workspace, at a fixed version that changes only when halugraph.com is updated. Claude Code loads them by itself;
there is nothing to install.

* **What you get:** `frontend-design`, and `example-skills` with eleven of Anthropic's example skills —
  algorithmic-art, brand-guidelines, canvas-design, frontend-design, internal-comms, mcp-builder, skill-creator,
  slack-gif-creator, theme-factory, web-artifacts-builder and webapp-testing. halugraph's own eight skills are in
  every project, as always; Codex and OpenCode use those.
* **What is left out:** of the two catalogues a workspace holds only files under the Apache License 2.0 or the MIT
  License (halugraph.com's choice), plus one without a licence that Claude Code needs to load them: the example
  skills' catalogue index (`marketplace.json`: the plugins' names, paths and one-line descriptions, and its owner's
  name and e-mail address). So `doc-coauthoring` (it has no licence), canvas-design's fonts (SIL Open Font License),
  theme-factory's showcase PDF (it embeds fonts under other licences; the ten themes are still there as text) and
  web-artifacts-builder's ready-made component archive (`shadcn-components.tar.gz`, packed without its licence
  notice) are not there.
* **No plugin error.** example-skills still names `doc-coauthoring`; an empty folder stands in for it, so Claude
  Code's `/plugin` screen shows no plugin error and the other eleven load.
* **Plugins kept in Anthropic's official catalogue itself cannot be installed here** — code-review, for one, and
  playground, typescript-lsp and context7 of [More plugins you can add](agent.md#more-plugins-you-can-add): the
  workspace's copy of that catalogue holds only frontend-design, so `claude plugin install` stops with *Source path
  does not exist: /opt/claude-plugins/marketplaces/claude-plugins-official/plugins/…* (or `…/external_plugins/…`),
  although `/plugin` lists them all. Most entries of that catalogue, figma among them, come from their makers' own
  repositories; Claude Code fetches those from there (not tried on halugraph.com yet).
* **Anthropic's document skills** (`document-skills@anthropic-agent-skills`: Word, PDF, PowerPoint, Excel) are not in
  a workspace: their licence allows no copies. Installing them says *Successfully installed* all the same, but brings
  only a second copy of the eleven example skills, and `claude plugin list` then shows *✘ failed to load* with
  *Path not found: …/skills/xlsx*. Don't install them; if you did, `claude plugin uninstall
  document-skills@anthropic-agent-skills` removes them again (*✔ Successfully uninstalled plugin: document-skills*),
  and the next session has only the eleven.
* **Updates come with halugraph.com.** `claude plugin marketplace update anthropic-agent-skills` (or
  `claude-plugins-official`) answers *Marketplace 'anthropic-agent-skills' is seed-managed (/opt/claude-plugins) and
  its content is controlled by the seed image. To update: ask your admin to update the seed.* There is nothing for
  you to update: the version moves when your workspace restarts after an update of halugraph.com.
* **A workspace made before the plugins were built in** switches to the built-in copy as well (tried on a similar
  home, not on halugraph.com yet): its next session loads the same plugins and skills from it. The copies Claude Code
  fetched into your home earlier (`~/.claude/plugins/marketplaces/` and `~/.claude/plugins/cache/`, about 50 MB) stay
  there, unused.
* **Plugins from other catalogues** (marketplaces) install into your home, as on your own computer
  (`claude plugin marketplace add …`, then `claude plugin install …`; not tried on halugraph.com yet).

**A project imported with different agent files.** When a project came from a `.zip` (or from GitHub) with
agent files that differ from halugraph's own, the **Agent** panel says so where it usually says *It is your
project*: *This project was imported from a .zip with agent files that differ from halugraph's own:* and up to
five of them. *They decide what your agent may run without asking. Choose **Yes, I trust this folder** only if
you trust them — for example, because you changed them yourself.* (Codex: **1. Trust and continue**; OpenCode
asks nothing and loads them as it starts, so the note says to start it only if you trust them.) Tutorial step 10
sends you to that note too. **Hide this note** removes it for this project once you have looked. The note
informs, it does not stop anything: **Start** works as always — and files that match halugraph's own do not make
a project safe either ([New project from a .zip](#new-project-from-a-zip)).

## halugraph AI

halugraph.com can run OpenCode with **halugraph AI**: Google's Gemini, paid for by halugraph.com, up to a
daily budget (on your dashboard; $5.00 a day unless the operator set another; it resets at 00:00 UTC). Nothing to sign
in to: **it starts by itself when you open a project**, and you can write your first message right away. To start it by hand,
in a project's **Agent** panel choose **OpenCode**, then **halugraph AI** under **Model for OpenCode**, then **Start**. Not there? Restart your workspace (**File → Restart workspace…**). The other choice, **Your own AI**, is
OpenCode with a model provider of yours, as above.

* **Which Gemini model.** The Agent panel names it, for example Gemini 3.8 Flash. Where your site offers several, such as Gemini
  Helium and Gemini 4 Carbon, choose one under **Gemini model** before you press **Start** (the group is called **Model** where your site also has one that is not at Google). The panel says what each is for and
  how much faster it uses your budget: Gemini 4 Carbon about 2.7 times as fast as Gemini Helium. halugraph remembers your choice for the project,
  also for the next automatic start; until you choose, it starts the site's default. In OpenCode you can switch
  at any time: type `/models`. A model that needs more budget than you have left today cannot be started; the others still can.
  When halugraph AI starts by itself, its notice says which model it is, why it is not the one you chose, and which others use your budget faster.
* **A model that is not at Google.** Your site may also offer one that runs on a computer of whoever runs the site. It then stands last
  under **Model**, and the panel says whether that computer can be reached. It is free and uses none of your budget, so it also works when
  the budget is used up. Everything OpenCode works with goes through halugraph.com to that computer, which keeps it in memory for a while,
  and not to Google. Expect less of it than of Gemini: it is a smaller model, a long session can take minutes before the first word, and
  the computer may be off. halugraph never changes between it and Gemini for you, and it never starts by itself: once you started it,
  nothing starts by itself in that project until you start Gemini again. A session started with it stays with it, so nothing of it goes to
  Google; `/models` has no Gemini model there. In a session started with Gemini, `/models` can switch to it and back: the whole session so
  far goes along, and the titles go on to Google. An older session you open there with `/sessions` goes on with the model it used last. To
  keep a session off Google, start it with the other model.
* **Use my own AI.** The chat and the **Agent** panel say when halugraph AI started by itself, and what goes where. Press **Use my
  own AI** there to stop it and choose another one, or to connect one by hand. halugraph.com remembers that for the project,
  on all your devices, until you start halugraph AI by hand. A message the agent has not taken yet waits for the next one. Once you
  hid the note, the same choice is in the agent's menu below the chat (**⋯**) and at the top of the Agent panel.
* **When it does not start by itself:** you chose another AI for the project, today's budget is used up, you stopped it (it stays
  stopped until your workspace starts again), or the project was imported, or changed by **Pull and merge**, with agent files that differ from halugraph's own:
  read the Agent panel's note first, then start it there. halugraph does not notice files that you fetch with `git pull` in a terminal.
* **What a start uses.** A few small requests of your budget. While it waits for your first message it uses nothing more, and
  it does not keep your workspace awake.

* **What goes where.** Everything OpenCode works with — your messages, the project files it reads, the output of the
  commands it runs — goes through halugraph.com to Google's Gemini API. halugraph.com uses Google's paid tier: Google
  does not use it to improve its products, but keeps it for a limited time to detect abuse. With Gemini Helium and the Gemini 4
  models Google may also keep parts of a session for up to 12 hours, so that repeated steps cost less. halugraph.com records how
  much you used per day, not what you sent, and sends Google a pseudonymous id for your account (not your name) so
  that misuse is traced to one account. OpenCode keeps its own sessions in your workspace, as always.
* **Pictures and PDFs** OpenCode reads are sent again with every later step, so a long session with many of them uses
  more of your budget. **Sound and video files are not heard or seen** through OpenCode.
* **When the budget is used up**, OpenCode shows "Your halugraph AI budget for today is used up; it resets at 00:00
  UTC. You can still use your own AI." and halugraph shows a notice ("Agent stopped: …") with **Use your own AI**.
  If a compile was running: cancel it (the notice's **Cancel compile**), start your own AI, and compile again — or
  continue the session with your own AI through `opencode --continue`. If everyone's budget for the day is used up, it
  says "halugraph AI has used today's budget for everyone; it resets at 00:00 UTC." A single step that needs more than
  you have left says "This step needs more of your halugraph AI budget than you have left today. Start a new session
  (/new) to send less, or use your own AI." Where your site offers several models, it also names a cheaper one that still fits:
  press **Open terminal** in the notice and type `/models` or `/new` there.
* **Continuing a session** after your workspace stopped: `/tmp/halugraph-ai/opencode --continue` in a terminal tab.
  A plain `opencode --continue` uses your own AI. It goes on with the site's default model; for another one:
  `/tmp/halugraph-ai/opencode --halugraph-model=gemini-4-carbon --continue`. Where your site also has a model that is not at Google
  you always have to name one, because the whole session goes to it, and `/models` then has the models of that side only: without a
  name the command stops and lists them.
* **"Restart your workspace to get its current models"** means that your site changed its models since your workspace started: press
  **Restart workspace** there.
* halugraph AI works only inside your workspace; its key (in `/tmp/halugraph-ai/`) is useless anywhere else and
  changes at every start. Anything in your workspace can use it within your budget, but it is meant for working on
  your projects. Your site chooses the models and how much they think; your own OpenCode config cannot change
  that, nor add Google Search or other Google tools.

## Your own assistant

You can let your own assistant, such as Claude or ChatGPT, into your halugraph account. Then you ask it how your projects are doing, open
one, or pass a wish to the agent there, by typing or, where the assistant offers it, by voice. This works on sites that switched it on: there the
dashboard has the card **Connected assistants** (on a phone under **Settings**). You need no key: the assistant sends you to halugraph, you sign in as
always and agree.

### Connect it

The card shows the *Address for your assistant*, for example `https://halugraph.com/_/mcp`. Press **Copy address**, then:

*Add it to Claude*

1. Open <https://claude.ai/customize/connectors> in your browser and sign in to Claude. On a phone, if the link opens the Claude app, type
   claude.ai/customize/connectors in your browser instead.
2. Choose Add, then Add custom connector.
3. Paste the address and choose Continue, then Add.
4. Choose Connect. Sign in here and press Connect again.

In a Team or Enterprise plan an owner of the organization adds it first. With Claude's free plan you can add one such connector.

*Add it to ChatGPT*

1. Open <https://chatgpt.com/plugins> in your browser and sign in to ChatGPT. On a phone, if the link opens the ChatGPT app, type
   chatgpt.com/plugins in your browser instead.
2. Choose the plus button, then Add custom MCP server.
3. Enter a name, paste the address as Server URL and choose OAuth.
4. Read the risk warning, choose I understand and want to continue, then Create as a plugin.
5. Sign in here and press Connect.

ChatGPT offers this on the web only, and not in every plan.

halugraph's page says which assistant asks, which account it will act as (**Not you?** signs that account out) and where you return to. **Continue only
if you just asked your assistant to connect.** Untick *Open your projects, send work to your agents and answer their questions* when it should only look.
If you signed in more than 10 minutes ago, the page asks for your password (or GitHub) once more. *This request has ended* means that you waited more
than 10 minutes or opened the page in another browser: start again in your assistant.

### What you can say

* "Which projects do I have?"
* "What is my game doing?" or "Is it done?"
* "Open space jump." It takes a few seconds, up to a minute the first time.
* "Make the jump higher and build it." The assistant passes this to the agent in your project. It does not do the work itself.
* "Yes" or "No", when the agent asks something.
* "Read me the whole answer."
* "Undo that." This is a wish to the agent, not a button.

Good to know:

* Say the whole name of the project when you want something done. For questions the beginning is enough.
* The assistant cannot call you back. Ask it when you want to know.
* An agent must be working in the project. If none is, your message waits there: open the project page and start one.
* If the workspace fell asleep, you hear how things stood when halugraph last looked. An unfinished wish is gone then: open the project and say it again.
* Asking does not keep your workspace awake.
* What you have not saved in an open window is not part of what the agent sees.
* The assistant opens a project only if there is room. It never closes another one; you do that on your dashboard.
* After an update halugraph may say that you should restart your workspace once.

### What it cannot do

* It cannot delete, publish or push anything, open your files or a terminal, or see keys and passwords. It cannot rename or save anything either,
  stop a project, or start an agent.
* It cannot answer questions about deleting, sign-ins, pushing or publishing. The agent is told to mark those, and then only you can answer them, in the
  project window. But your agents can do more than the assistant, and they follow the messages it sends.
* It cannot send more than 6 messages a minute or 100 a day, or open more than 10 projects a day.

### Your texts, and ending it

* What your projects' agents write is passed to your assistant and its maker.
* While an assistant is connected, halugraph keeps a short note per project outside your workspace: the last reply, the open question and how the build
  went. It is deleted after 7 days, or when you disconnect your last assistant.
* Never tell an assistant passwords or keys.

**Connected assistants** lists yours, at most 5, with what each may do and when it was last used. **Disconnect** ends one at once. A connection also ends
after 30 days without use and after 90 days at the latest; **Sign out everywhere**, a new password, and **End** on the browser you agreed in
end it too. An ordinary **Sign out** does not. For a week the dashboard tells you about each new connection: if that was not you, disconnect it and change your password.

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
| disk | 5 GB for new accounts; your dashboard shows yours (a little is used by the file system itself) |
| processor, memory | 4 cores, 6 GB of memory (no swap) |
| network speed | 100 Mbit/s into your workspace, 20 Mbit/s out of it (where your site sets a limit) |
| projects | 20, of which 4 open at the same time |
| one attachment | 50 MB |
| published sites | 10, each up to 100 MB and 5000 files (where your site offers publishing) |
| upload a .zip | 95 MB, 50 000 files and folders, sent within 15 minutes; 10 an hour |
| download .zip | 2 GB and 200 000 files each; 20 an hour and 10 GB a day |

The network speed counts what your workspace downloads and uploads on the internet — package installs, git,
your agent — not the editor, previews or downloads from the dashboard, which stay fast. A new limit applies
the next time your workspace starts (**Restart workspace**).

The disk is your own: it fills up like a full drive. The person who runs halugraph.com can give you more.
A 5 GB disk shows as 4.8 GB, because the file system's own tables are part of it. Your disk use is on the
dashboard, and the project page warns you:

* from **80 %** a banner shows how full the disk is;
* from **95 %** a warning also pops up every time you open a project;
* at **98 %** the disk counts as full: uploads, compiles, new projects and pulls are refused until you
  make room. Saving still works until the disk is completely full.

### Free some space

* **Old compiles:** **Delete old compiles…** in the [Compiles panel](compiling-and-preview.md) (every compile keeps a
  copy of the app, and of its `node_modules` when it has its own).
* **Projects and trash:** delete projects you no longer need, then **Empty trash** on the dashboard: a deleted project
  uses space until then.
* **npm's cache:** `npm cache clean --force` in a terminal. npm downloads again what it needs.
* **Old attachments:** **File → Clean up unused attachments…** removes the pictures, sound and video that no node uses
  ([Attachments](attachments.md#cleaning-up-unused-files)).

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

**Featured on halugraph.cc.** The people who run halugraph can **Pin** published works to `https://halugraph.cc/`.
The first one fills the screen and starts by itself; the others are cards a visitor starts one at a time. A card
shows your build's link-preview picture — the one the App node makes, a still PNG, JPEG or WebP of at most 4 MB and
100–4096 pixels — or, without one, your work's description, always with its title and your name. On halugraph.cc your
work runs inside the page: works that use the camera, microphone, MIDI or motion sensors, offer downloads, or navigate
away don't work there — make sure yours still makes sense without them. While one of your works is shown there, its row
on the dashboard and the project page's Publish dialog say **Featured at halugraph.cc**. Republishing takes it off until
an administrator has looked at the new build (the row says **Awaiting review at halugraph.cc** meanwhile).
Unpublishing it, moving its project to the trash, a takedown or losing access to publishing takes it off for good —
publishing again doesn't bring it back; only the administrators can pin it again.

**Your artist profile.** The **Artist profile** card on the dashboard sets how halugraph.cc shows you: an **Artist
name** (without one, your GitHub name, else your login), always shown with your login, and a **Homepage** (an
`https://` address, linked from your name on halugraph.cc and at the top of `https://<your login>.halugraph.cc/` when
you have no default site). Names that look like halugraph or its staff are refused. Turn on **Don't feature my
works** and the administrators can't pin your works; turning it on takes off any that are pinned now.

**For administrators.** The admin page's **Featured works** card lists the pins in order — the first one shown is the
hero — with **Approve** (for a work republished since: it puts the new build you looked at on the page; and for one
whose artist profile changed since you approved it: approving it again says you have looked), **Move up**, **Move
down**, **Move to…**, **Make hero** and **Unpin** (the toast that follows offers **Undo**). Moving never approves.
**Pin** is in the card's search and on the **Published sites** rows; it takes the build you see, and is off, saying
why, for an owner who turned on **Don't feature my works**, when the most pins are reached, or while `featured.json`
is damaged.

## Privacy and backups

* **The person who runs halugraph.com can read your workspace** — your files, your projects, your
  agents' sign-ins. Do not keep anything there you would not show them.
* Administrators can see your disk use and stop your workspace, but halugraph gives them no way to open
  your projects, terminals or files from the app.
* halugraph AI requests pass through halugraph.com to Google, or to a computer of whoever runs the site if you chose the model there
  (see [halugraph AI](#halugraph-ai)); halugraph.com
  keeps only how much each request used and how it ended (its size, cost, status and time, and for a day the last
  error you got) — not what you sent.
* What a connected assistant reads goes to its maker, and halugraph keeps a short note per project for it
  ([Your own assistant](#your-texts-and-ending-it)). Without one, neither happens.
* **halugraph.com keeps no backups — Push or Download .zip is your backup.** Push your projects to GitHub
  regularly, or download them ([Download .zip](#download-zip)); a project that only lives in your workspace is
  lost if the disk is.
* When your invitation is withdrawn the page says **Your access was removed**: your workspace stops,
  your data stays.

Questions about your access, limits or data go to the person who invited you. Problems with the app
itself: [Troubleshooting](troubleshooting.md).
