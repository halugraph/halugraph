# Changelog

## Unreleased

### A local model for halugraph AI

- **`ai.local` in `cloud.yaml` names a model on a computer of the operator's**, beside the Gemini models (asked for: "can we make a halugraph ai mode that uses this server?
  make an option in addition to the other models halugraph can use"). Spec §13.17 *The local model*. It is for everyone who has halugraph AI, costs nothing and is never
  the default. Without the key nothing changes. A release from before it refuses the key. New: `isAiChoiceId`,
  `isAiLocalModel`, `aiLocalFor`.
- **The broker's route for it**, `POST /local/v1/chat/completions` on a workspace's own socket, to a model server behind `/run/halugraph-local/llm.sock`. The body is checked and
  written anew (pictures only inside the request, bounded output), the answer passes as it comes. Two requests per user and four in all, two running at once, a free turn first to
  whoever has none; a user who holds both gives the newer one up when somebody else has waited 30 s. Each user's prompt starts with a secret text of its own, so nobody can probe another's through the server's cache. A failed connection
  asks the server again before the model counts as off. `hello.local` and `user.local` give the gateway its state. No slot, budget, usage file or journal count is
  shared with Gemini.
- **A workspace offers it to OpenCode** as a second provider, `halugraph-local`, whose heading in `/models` says "not at Google". `POST /api/agents/launch` starts it with
  `aiModel: 'local-…'`. There is no silent change between it and Gemini: a local model that is not there is a 409, a start without a name is Gemini's default, it never starts by itself,
  and a session started with it stays with it, titles too: OpenCode opens an older session with the model that one used last, so such a run has no Gemini provider at all. Where a site has one, `/tmp/halugraph-ai/opencode --continue` asks for `--halugraph-model=<model>` first, and the session then goes there and nowhere else. `/me` says `ai.local` with its state;
  a budget used up at Google does not touch it. An older workspace ignores it until it restarts.
- **The Agent panel offers it** last under **Model**, with where it runs, whether it can be reached and what goes where; the note for Gemini says there that a session started with Gemini goes on sending its
  titles to Google. Try again, a terminal's Restart and one click stay with the model chosen, or say why it cannot start. A problem of Google's stops Gemini's sessions only and names the local model as a way
  on; where a terminal may have been switched, the notice says "Gemini stopped", not "Agent stopped". Its tab has the model's name. The choice is remembered per project (`halugraph.launcher.aiLocal.v1`); while it is, Gemini does not start by itself there. The dashboard's card has a line for it.
- **How to connect the model's computer**: runbook "A local model", with a check and an undo for each step; `ai.local` is in the example `cloud.yaml` as comments. New in `deploy/ornio`: a tmpfiles file
  for the socket's folder, an sshd block for an account that can open unix sockets and nothing else, the tunnel's unit, and a drop-in that gives the model server its own account, no network and a memory limit.
  `release.sh` notes when an installed one of the site's two files differs from the release's.
- **`doctor` has `ai-local`**: it fails when somebody but the broker and the tunnel can enter the socket's folder, or the socket is not one, and only warns while the computer is off.
- `npm run dev:cloud -- --local-model` tries it against a fake model server.
- **A request body in tiny chunks no longer costs the broker gigabytes**, on Gemini's route too: small pieces are copied together as they arrive.
- Inside: reading a body and the log of refusals moved from `broker.ts` to `requestParts.ts`, for both routes.

### atto programs

- **halugraph shows atto programs as graphs** (asked for: "rewrite the editor to be just another graph view in halugraph", "i want both, with the
  ability to zoom in in a function and it expands / draws in place, or the ability to open it as a "subgraph""). Spec §15, docs/user *programs*. Read-only: files `atto/<name>.atto`
  that the agent or you write; the drawing follows them, also when a file is renamed or comes back. The Explorer has a section **Programs**, and only then; `Ctrl+P` finds
  them; in the simple view and on a phone they are under **Graph**. A project without such files looks as before. **Open an example atto program** in the command palette
  and four links in the documentation show examples without a file.
- **Every type that an edit changes is shown**, also in lines that nobody touched, compared with what you have seen. The language allows a later line to decide a
  type on that condition.
- **A program cannot hold the page or the server.** Checking runs in a worker and ends after 10 seconds; a pipe, an endless device, a huge file or a link out of the
  project is listed with the reason and not read. New routes `GET /api/atto`, `GET /api/atto/file`, message `{type: 'atto'}`; none writes.
- **An error stands where two types meet**, with the lines that brought them and a conversion that would do. The details of a line say with which types its calls are called and
  what its conversions can lose. Long names, deep blocks and thousands of parameters keep their place, on a phone too. If one version breaks the drawing, the next one is drawn again.
- `Ctrl+P` also finds the functions of the programs that are open.
- The checker is a copy of the language's own (`src/shared/atto/core/`, with its license), taken by `scripts/atto-core.mjs` and held to its hashes by a test.

### The agent

- **halugraph says "Agent connected", not the name of a program** (asked for: 'it says "Claude code connected" even tho i'm using halugraph ai. i
  think it should just say "Agent connected" or something like that, not the backend'). Spec §7.1, §7.5, §7.8, §11.6, §13.19, docs/user *agent*,
  *editor*. The chip, the status bar, the Agent panel, Welcome, the chat, the launcher once connected, tooltips, the log line and what a connected
  assistant hears; the notice "Agent stopped" (was "OpenCode stopped"). Names stay where you choose or start a program, and on its terminal tab. New: `presenceTitle`, `AGENT_CONNECTED`, `NOTHING_HEARD`.
- **A wrong name no longer gives an agent the wrong instructions.** Models copied "Claude Code" from the manual's first example. halugraph now goes by the
  MCP client, or by the agent terminal a command came from, and only then by the name in `hello`. Spec §6.4 *The name*, §6.5. New projects' manual says `hello` without
  a name over MCP. Existing projects keep their manual; there a copied name still counts for an agent on the command-line client in a terminal of your own.

### Release signing

- **`sign-release` turns the echo off before it asks for the passphrase**, not just after: an answer typed or pasted at once could show on the screen.

### The terminal

- **A button shows and hides the terminal** (asked for: "the terminal also needs to have a visible hide button, like graph and preview
  do"). Spec §7.1, §11.1 *Hide*, docs/user *terminal-and-agents*, *editor*. The simple view has **Terminal** beside Graph and Preview; in the
  full editor **Hide** is at the right of the terminal's tabs, on a phone in the top bar. The program runs on, and the same terminals come
  back. In the simple view's bar the buttons are icons below 800 px (was 640 px), and Save below 480 px, so that all fit. New: `hideTerminals`,
  `showHiddenTerminals`, `HideTerminalButton.tsx`, `StripActions.tsx`.

### Agent CLIs

- **halugraph.com's workspaces get newer agents** (asked for: "we should update opencode, claude code and codex to their latest versions"):
  Claude Code 2.1.358, Codex 0.180.0 and OpenCode 1.19.6, from 2.1.287, 0.160.0 and 1.18.34. Checked on Linux with the real programs
  and fake models only; not on Windows. Older versions on your own computer keep working. A workspace gets them at its next restart
  after the release.
- **Codex again reads what each halugraph skill is for.** Codex 0.180 lists skills by name only; the `.codex/config.toml` of new projects
  and the workspace image turn that off. On your own computer, add `[features]` with `omit_skill_descriptions = false` to an older
  project's file. Spec §11.7.
- **A workspace runs the Codex of its image.** Codex started a background copy of itself from the home folder, so an existing home would have
  stayed on 0.160.0. The image's `/etc/codex/config.toml` turns that copy off, which also saves over 400 MB per new home. Spec §13.4.
- Claude Code's first question now reads *Trust this folder?*; the docs say so. halugraph AI knows the two new "too large" texts OpenCode 1.19
  compacts on.
- Tests: `aiOpencode.test.ts` really sends a request over the limit now, and its relay case and `opencode-tui.spec.ts` no longer fail for reasons of their
  own. They did so with 1.18.34 too.

### halugraph AI

- **halugraph AI starts by itself when you open a project** (asked for: "If halugraph AI is available, it should be auto started, and the
  user can switch later to their own if they prefer"). Spec §13.17 *It starts by itself*, §6.5, §11.2, §13.4, docs/user *cloud*. In the
  simple view, the full editor and on a phone; once in a run of the project server, which decides, so two open pages start one. The chat and
  the Agent panel say so, with the note on where messages go, and **Use my own AI** stops it, leads to the choice and is remembered for
  the project on every device. Not when you chose another AI, stopped it, the budget is used up, or the project came with agent files of
  its own, also through **Pull and merge**, which now notes them as an import does. While nobody uses it, it keeps no workspace awake and makes no model requests. New: `AgentLaunchRequest.auto`,
  `AgentsAvailableResponse.autoStart`, `TerminalInfo.auto`, `POST /api/agents/auto-start`, `HostedStartOptions.pulledAgentFiles`, `src/ui/launcher/autoStart.ts`.
- **OpenCode with halugraph AI starts in a workspace again.** Docker mounted `/tmp` so that nothing there may run, and the
  launcher ended with "Permission denied". Spec §13.4 says `exec` now, and `doctor`'s probe workspace runs a program from
  `/tmp`. A workspace gets it at its next restart.
- **The ground for two Gemini models to choose from** ("do the work for the new google models"). Spec §13.17 *Several models*, *Metering*,
  *Errors*. The shared contracts can name up to four models, the texts for choosing
  another one are written, and the meter can charge cache writes, for which Google asks 1.25 times the input price on all Gemini 4 models,
  Gemini Helium included, from 2027-01-12.
- **`cloud.yaml` can list up to four Gemini models** (`ai.models`, each with `thinking` and a `note`), and a price can have `cache_write`; the
  thinking levels `minimal` and `xhigh` are accepted. Spec §13.17 *Configuration*, *The broker*, *One request*. The broker checks and prices each request by
  its own model. A day is used up only when not even the cheapest model fits; a step that is too dear for one model names a cheaper one that
  does fit. `halugraph-cloud ai usage` shows the use by model, and `doctor` checks each model's price and thinking level.
- **`halugraph-cloud ai preflight --key-file <file>`** asks Google whether the configured models work before users can reach them. It uses the real
  key and costs a little.
- **Two cases in which the meter counted too little are fixed**: a request that is still being sent at 00:00 UTC is charged at the new day's price, and an answer of Google without a count of
  its input is charged its whole reservation. `doctor` warns before 2027-01-12 when a Gemini 4 price has no `cache_write` for that day, or one that is too low.
- **Also on a site with one `model:`**, which needs no change in `cloud.yaml`: requests tell Google not to store them (`store: false`) and carry no
  `temperature`, `topP` or `topK`; a small `context_tokens` no longer lowers what a request reserves; a step that is too big for what is left of everyone's
  budget is refused as such, not as "used up"; the broker's journal line names the model.
- **A workspace can offer several Gemini models in OpenCode.** Spec §13.17 *The gateway's side*, *The workspace's side*. Where a site
  lists models, `/models` in OpenCode switches between them, titles and summaries go to the cheapest one, and the launcher takes
  `--halugraph-model=<model>`. `/me` and the admin overview carry the models. A site with a single `model` gets the same launcher as before; its
  `opencode.json` only disables two more variant names.
- **A project's launcher can start OpenCode with one of the site's models.** Spec §11.3, §11.6, §13.17 *The launcher*. `GET /api/agents/available`
  lists the models of the workspace, `POST /api/agents/launch` takes `aiModel`, by hand and with `auto`, and the terminal says which model it was started
  with. That model runs, or none: also in a project that was open when the site's models changed. With a single `model` all of it reads as before. For tests: `harnessAiModels()` and `startCloud({ aiModels: true })`.
- **Choose the Gemini model in the Agent panel.** Spec §13.17 *The launcher*, *Dashboard and admin*, docs/user *cloud*. Where a site offers several
  models, **Gemini model** stands below halugraph AI: what each is for, how much faster it uses the budget, and whether today's budget still allows it. The choice is
  remembered per project; one-click starts, Try again, Restart and the automatic start keep it, and the notice of an automatic start names the model, says
  which others use the budget faster, and why the chosen one did not start. When the
  site and a running workspace have no model in common, the panel offers a restart. After a step that was too dear, "OpenCode stopped" leads to the terminal, where
  `/models` and `/new` are typed. The dashboard's card names the models, the admin's shows the use of each. The note and the docs say that Google may keep parts
  of a session for up to 12 hours with these models. A site with a single `model` looks as before.
- **The example `cloud.yaml` lists the two new models**, Gemini Helium (the default) and Gemini 4 Carbon, with today's prices and those from
  2027-01-12, at $10 per user and $25 in all a day. Spec §13.9, §13.12, §13.17 *Upgrades*. A running site changes nothing by itself: the runbook's "From one
  model to two on a running site" has the owner's steps, from the preflight on a copy to the way back; the old model stays in the list for some days, so that open projects go on. It also says what Google's billing tiers
  allow, and that the key is restricted to the host's /64 network, because temporary IPv6 addresses change. `halugraph-cloud dev` offers both models, with the
  fake Gemini. `DEPLOY.md` lists the releases of 2026-12-29 and 2026-12-30.

### Assistants

- **Connect your own assistant** ("switch them on i want to test them"). Spec §13.19 *The page*, *In the account*, docs/user *cloud*: Your own assistant. The page at `/_/connect` says who asks, as whom,
  where you return to, what it can and cannot do, and what happens to your texts; sending work can be unticked. The dashboard has the card **Connected assistants**, also on a phone: the address to copy, the steps for Claude and
  ChatGPT, the list with Disconnect, and a notice for new connections. Ending a session, "Sign out everywhere" and a new password say which assistants they disconnect. The admin's list shows how many a user has.
- **`assistants:` may be switched on now**; it stays off until `cloud.yaml` has it. The runbook "Assistants" has the steps, with the Cloudflare settings; `doctor` has five checks (`assistants-*`).
- The sign-in on the way to that page keeps the connection to the window that opened it (`Cross-Origin-Opener-Policy: unsafe-none`, there only).

- **The ground for connecting your own assistant, such as Claude or ChatGPT, to your account** (asked for on 2026-12-29: "we should also have an mcp
  endpoint where users can login"). Spec §13.19 (new), §13.2, §13.3, §13.9–§13.11, Appendix A.5, DEPLOY.md, the runbook. With `assistants:` in `cloud.yaml` the
  gateway has a sign-in for assistants and `/_/mcp`, where a connected one can list all projects of its user. No tool deletes anything. "Sign out everywhere", a new password, a removed
  user and an administrator end a connection at once, also in the middle of a call. A stolen token that is used beside the real one ends the connection.
  An approval whose session ended while it was being sent connects nothing. While an account cannot be read its assistants are refused, not disconnected.
- **The assistant can work with your projects**: `ws_status`, `ws_read`, `ws_open`, `ws_send` and `ws_answer` beside `ws_projects` ("assistand should be able to list and open any
  workspace (but not delete)"). It opens any project without stopping another, passes your wish to the coding agent, reads its questions to you and passes on your answer, except to a question that
  only the project window may answer. Answers are short sentences made to be spoken; text from a project comes without links, Markdown and hidden characters. Asking keeps no workspace awake: when it sleeps, the **last
  note** answers, which the gateway writes right before a stop and once a minute while a message is open, only for users with a connected assistant. At most 6 messages a minute and 100 a day, 10 openings a day.
  Right before every effect the gateway looks once more whether the assistant is still allowed to. The same words twice are sent once, but a message that was lost, or never arrived, can be repeated at once.
- **Without `assistants:` nothing changes**: every address
  answers as before, which a test compares with answers recorded before the change.
- `npm run assistant:try` plays an assistant against `npm run dev:cloud`; with `npm run dev:cloud -- --fake-agents` and `--talk` a whole conversation.

### The terminal on a phone

- **The terminal works with fingers** (asked for: "swipe up/down in the terminal needs to send up/down keys to the terminal, so mobile
  users can navigate terminal menus"). Spec §11.1 *By touch*, docs/user *terminal-and-agents*. A swipe is an arrow key, two fingers
  scroll, and a row below has the keys a phone lacks, with Paste. A tap opens a link, also one broken over several lines; a long press
  selects and copies. So the first start and the sign-in of Claude Code, Codex and OpenCode work from a phone. With a mouse
  nothing changes. New: `gesture.ts`, `touchInput.ts`, `touchKeys.ts`, `screenText.ts`, `KeyRow.tsx` in `src/ui/terminal/`.

### The editor on a phone

- **The editor has a phone layout** (asked for: "also halugraph.com signed in user ui needs a mobile first option"). Spec §7.1 *The phone
  form*, docs/user *editor*. One screen at a time: the chat first, a bar at the bottom with Chat, Graph, Preview and More, and the
  dashboard one tap away. Notifications and the agent's questions no longer cover the graph, the on-screen keyboard never covers
  the message box, also held sideways, and Back goes one step up without moving the app in the Preview back. The guide leads through the
  screens; its invitation is in the chat. A window that changes between the two forms keeps what you type.
- **A slow connection shows that the project opens** (*Opening the project…*, with a link to the dashboard) instead of an empty page, and the
  gateway sends the editor's and the dashboard's files with gzip. Spec §7.1, §13.6.
- **Phone layout** is one setting for the dashboard and the editor: under More, and as **View → Phone layout…** on a computer. A window
  narrower than 768 pixels gets the phone layout by itself; **Never** keeps the old one.
- **The page of the phone layout neither scrolls nor zooms** (asked for: "by default the view on mobile should be non-zoomable", "also it
  has vscroll, it shouldn't"), in the editor, the dashboard, sign-in and sign-up; longer dashboard pages still scroll. The graph and
  pictures keep their zoom, and **Allow zoom** gives the page's back. New: `src/ui/layout/phone/`, `src/shared/backStack.ts`,
  `visibleArea.ts`, `pageZoom.ts`.

### The dashboard on a phone

- **The dashboard, the admin page, sign-in and sign-up have a phone layout** (asked for: "signed in user ui needs a mobile first
  option"). Spec §13.6 *The dashboard on a phone*, docs/user *cloud*. Projects come first, one tap opens one, and New project is
  under the thumb. The other cards are screens behind a bar at the bottom, the project menu is a sheet, dialogs fill the
  screen, and Back closes what is on top.
- **Settings → Phone layout**: Automatic (the default), Always or Never, remembered per browser. With Never on a phone, a button at
  the top leads back to the setting. On a desktop the new Settings card is the only change. New: `src/shared/phoneLayout.ts`, `src/dashboard/phone/`, `scripts/phone-audit.mjs`.

### The graph by touch

- **The graph editor works with fingers** (asked for: "signed in user ui needs a mobile first option"). Spec §7.3 *By touch*,
  §7.2, docs/user *keyboard-and-mouse*. One finger pans, two zoom, a tap selects, a long press opens the menu. A bar below the canvas
  has the actions of the selection, and **Connect** wires two nodes with two taps. The Inspector and the Library open as sheets
  where they are not on screen. This is for tablets and touch screens; the phone layout builds on it. With a mouse
  nothing changes. New: `components/Sheet.tsx`, `components/backCloses.ts`.

### Assistants, the project server's part

- **Groundwork for using your projects from your own voice assistant** (asked for: "we should also have an mcp endpoint where users can login
  with their voice gate and use their workspaces and such"). Spec §13.19 (new), §5.4, §6.2, §6.3, §6.7. The endpoint itself is not there yet: nothing
  can be connected until the gateway has it.
- **"via Claude" in the chat.** A message or an answer that came through an assistant says so in the chat and in the stored conversation. The agent is
  told that it may be misheard, and that it is no confirmation for deleting, sign-ins, pushing or publishing.
- **Questions only the project window can answer.** The agent begins the question with `[in the window]`; an answer through an assistant, or from the agent itself, is
  refused. It works with the clients and agent files existing projects have. The marker counts anywhere in the question, also in quotes.
- **`GET /api/brief`**: the state of a project in at most 32 KB: the agent, how far each message is, its replies, open questions, the build. Notifications, dialogs and
  tasks have the `messageId` they belong to.
- **A message is quoted to the agent after every kind of line break**, also a lone CR, a form feed or U+2028, and also one from the window: no line of it can pass for halugraph's own text.

### Brands

- **A deployment can have its own name and look** (asked for on 2026-12-29: "add per deployment white label support, with
  halugraph.com becoming one such whitelabel"). Spec §13.18 (new), §13.1, §13.9, DEPLOY.md, the runbook. `brand:` in `cloud.yaml` names a folder with the name, the
  site's name, the name of the site's AI, colours, texts, links, and optionally a style sheet, font, logo, icons and picture. The landing page,
  sign-in and sign-up, the dashboard, the admin page, the editor, link previews, the Featured page, icons and every message of the gateway follow it. Without `brand:` not a byte changes, which a test compares with digests taken before.
- **The brand in the dashboard and the editor**, on a desktop and on a phone, dark and light, from the first frame: name, logo or wordmark, icon, the name of
  the site's AI ("halugraph AI should be renamable via whielabel settings too"), colours, corners and font. A brand with one mode has no theme switch. A long name (up to 40
  characters) ends in "…" or gives way to the icon, so no button leaves the window; text on a button or a message keeps its contrast under the pointer. New: `src/shared/pageBrand.ts`, `src/cloud/gateway/brandHtml.ts`, `src/ui/brandTokens.ts`.
- **Every sentence says the brand's names**: what a project's server and the AI broker answer, the first line in the chat, the tutorial, the connect card, the
  launcher, the documentation, the names of commits in History, and what the agent is told to call things. Texts that list Claude Code, Codex and OpenCode list the
  site's AIs, and "your own AI" is not mentioned where there is none. Commands, file names and project files keep the name halugraph; the guide says so
  above each page. The guide speaks of a hosted site: no installation, no downloads, nothing about "your computer" that is not so, and only the buttons and
  questions of the site's AIs (`siteGuideEdits.ts`). The pages a project server draws itself (list of builds, no build yet) have the brand's colours too. Leak tests read a whole site with several lists of AIs. New: `src/shared/siteNames.ts`, `src/server/siteWords.ts`, `src/ui/panels/docs/siteGuide.ts`.
- **`halugraph-cloud dev --brand <folder>`** shows a pack in the real pages on your own machine.
- **`halugraph-cloud brand check <folder> [--strict] [--json]`** names what is wrong, missing or hard to read in a pack, and `doctor` has a
  `brand` row, which also sees a folder the gateway cannot enter. The gateway does not start with a pack it cannot use, and `release.sh` does not switch to a
  release that could not use it.
- **Which AIs a brand offers** ("also make it a per-brand option which AIs are available"): `agents: [site, claude]` in a pack. The
  launcher shows only these, in this order, the first one preselected; the project server refuses to start another one; without `site` the AI the site pays for
  is off for everybody. The list is about what the site offers: in a terminal a user can still run any program with their own account. `doctor` has a
  `brand-agents` row, which fails when a brand offers only its own AI and that is off, or when the AI broker still runs with an older list. A workspace started
  before the list changed gets a line in the launcher with **Restart workspace**. Without the list nothing changes.

### Installable apps

- **Apps built in a new project can be installed on phones and computers** (asked for on 2026-12-29: "default app node
  should build PWAs as well"). Spec §3.4, §8, docs/user *compiling-and-preview*. The starter has a web app manifest, an icon, the
  iOS tags and room for the notch. `halugraph-picture.mjs icon` also makes the 192, 512 and maskable icons from the app's own
  `icon.svg`. The App node changes the name, colours and icon, or turns it off, in plain words. Games fill the screen. Offline use is not
  promised, and there is no service worker: published addresses and previews keep refusing them.
- **The page of a new app does not zoom on phones** (the same day: "by default the view on mobile should be non-zoomable"),
  also in Safari on an iPhone, which ignores the viewport tag. Scrolling, text fields, an app's own gestures and desktop zoom keep
  working. The App node can allow it, and the agent does for apps that are mainly for reading. The app runtime is 2.2.0.
- Checked in Chromium, not on real phones. **Existing projects keep their files**; docs/user says how to ask the agent for it.

### Phones

- **The page no longer scrolls behind the browser's address bar on a phone.** The editor, the dashboard and the sign-in pages took the
  height of the screen without that bar (`100vh`); they now follow what is visible (`100dvh`).

### Firewall retry

- **One unlucky moment no longer stops every workspace.** Spec §13.1, §13.4, Appendix A.5, `src/cloud/wsd/README.md`, the
  runbook. Docker rewrites its `FORWARD` jump whenever it makes a network. When that happened between wsd's own insert and
  its look at the result, wsd took the firewall for broken and stopped every workspace at once. A jump that the install's
  final check finds in place now counts as in place, and an incomplete firewall is installed again up to 3 times, a second
  apart and at most 5 seconds in all, with starts and jobs refused meanwhile. Then every workspace stops, as before.
- **A start under way when the firewall is found incomplete** no longer runs its container afterwards: until now a start
  whose volume was not mounted yet was missed by the stop, and could run until the next check a minute later.

### Sign-up with a CD-Key

- **New deployments give each user 5 GB** (asked for on 2026-12-29: "make new deploys have 5GB storage"). Spec §13.9, docs/user
  *cloud*. The shipped `cloud.yaml` says `limits.quota_gb: 5`. A configuration without the key still means 50, and running
  deployments keep theirs. The user guide has a list of ways to free space.
- **The sign-up page** `/_/signup` (the same request). Spec §13.2, §13.3 *Sign-up with a CD-Key*, §13.10, §13.11, §13.14, docs/user
  *cloud*. With `signup:` in `cloud.yaml` a person types or pastes a CD-Key, chooses a login name and a password and is signed in. The
  landing page and the sign-in page link it while it is open. A key that is refused says why and is not used up; without a
  valid key nothing is said about logins. `halugraph-cloud dev --auth password --signup` opens it and prints three keys. Without
  `signup:` it is a 404 and no page changes.
- **Accounts and CD-Keys** (the same request: "add "CD-Key" which will be asked for during sign
  up"). Spec §13.3 *Sign-up with a CD-Key* (new), §13.1, §13.5, §13.9, §13.10, Appendix A.5. With `auth: password` and the new
  `signup:` block in `cloud.yaml`, the operator makes batches of keys with `halugraph-cloud cdkeys create`, and accounts live next
  to `acl.yaml` in `gateway/signup.json`. New: `cdkeys create / list / revoke`, `users passwd`, `users delete`; `users revoke`
  blocks such an account for good, `users list` and `users retire` know them, `doctor` checks them, and `acl passwd` gives a new user
  `signup.quota_gb`. Without `signup:` nothing changes.
- **Password and CD-Keys cards.** Spec §13.3 *Sign-up with a CD-Key*, §13.10, Appendix A.5, docs/user *cloud*. People who signed up change
  their password on the dashboard: this browser stays signed in, the others are signed out. Admins see each batch of CD-Keys
  with who used which key and when, never a key.
- **Retiring a workspace without an image** answers "not found" instead of a failure, so a retire that was cut short can be repeated.
- **A lock left behind by a crash or a power cut** is taken over also when its process number belongs to another program by
  then, and never by two processes at once. This is the lock of the profiles, the published sites and the CD-Keys.

### Discussion first

- **The conversation has its own column** (asked for on 2026-12-29: "ai-prompting the halugraph should be the default
  UX, where to user discusses with a discussion agent (main)"; the first of several steps, `docs/discussion-first.md`).
  Spec §7.1, §7.5; docs/user *editor*, *agent*. A fresh or reset layout puts the Agent panel in a full-height column on
  the left (25 % of the width, 320–480 px), always on screen; Explorer and Library join the Preview under the
  Inspector (a finished build brings the Preview back to the front); Problems, Compiles, History and the terminals stay at the bottom. The message box is roomier there and has
  a new quick prompt, *Plan it with me*. A press on a row of a scrolled Library no longer jumps to the top of the list
  (the press landed on another node type), and a narrow graph toolbar shortens *Compile this graph* to *Compile*. Layouts saved in a browser are kept as they are: **View → Reset layout** gives
  the new one.
- **Background tasks: the agent stays free to talk while work runs** (the same request: "the discussion agent should be
  always avaiuable for new input from the user. side agents for work, and workflows for deep work sahl be used"; step 2
  of `docs/discussion-first.md`). Spec §6.6 (new), §2.3, §5.4, §5.6, §6.1, §6.2, §6.4, §6.5, §7.1, §7.5; docs/user
  *agent*. An agent that can start agents in the background (Claude Code) opens a task (`task start`, MCP `task_start`),
  hands the work over and waits for the next event again; the worker reads its brief with `task show` and reports with
  `task update`; an end, a question or the user's cancel comes back as a `task` event. While a task builds a compile,
  later compiles stay queued and every other event passes them. The Agent panel shows a card per task, or a
  *Background* chip on the compile's card. Codex and OpenCode, and projects with a client older than 0.3.0 on the
  command line, work as before. The python client is 0.3.0; `AGENTS.md`, `process/` and `tools/doc/` of new projects
  explain it (an existing project keeps its files). Tasks live in memory: a restart of halugraph forgets them, and a
  compile can still be finished.

- **Tracked prompts: the conversation can be stored with the project** (the same request: "tracked will be the ai prompts,
  the halugraphs and the attocode"; step 3 of `docs/discussion-first.md`). Spec §6.7 (new), §2, §2.2, §5.4, §5.5, §5.6,
  §6.2, §6.4, §6.5, §6.6, §7.5, §7.6, §13.8, §13.13, §13.15; docs/user *agent* ("What is stored"), *git-and-history*,
  *cloud*. Your messages, the agent's notifications, its questions and your answers go into Markdown files in
  `agents/conversation/`; your next save commits them, and the Agent panel shows them again after a restart. **Nothing is
  stored before you agree:** only a new project that halugraph makes with its own git repository starts with storing on;
  existing, cloned and imported projects ask above the message box. The choice is in the git config of that copy and
  never travels. A message or an answer can be left out, together with the agent's reply; stored messages can be deleted
  (earlier commits keep them, and halugraph says what git knows); Push asks once per destination before it sends a
  conversation, also when only earlier commits of the branch hold it.
  halugraph never appends to a file git tracks, so talking does not block Pull or a branch switch. An agent's `hello`
  carries the last 12 entries as a record. New routes `GET` / `POST /api/conversation` and `POST
  /api/conversation/delete`, refused on the agent socket; every other contract change is an optional field.
- **Groundwork for a chat-first start and for graphs by default.** The entries below use it. Spec §2.3, §5.3, §5.4, §6.2, §6.5, §7.1, §7.2, §13.6.
  - `POST /api/agent/message` takes `view: "chat"`: the user sees the conversation, not the graph. The agent's
    instructions then ask for plain words and few questions, and count a message that says what to make as asking for a
    build. The window sends it when no graph is in view; without it every text is what it was. The `AGENTS.md` and `tools/doc/`
    of new projects and the MCP tool `compile_request` leave it to the event's steps what counts as asking.
  - Shared types for graph operations and the agent's graph changes; the functions that decide which view a
    project opens in (`state/view.ts`); `isUserRequest` in `security.ts`.
  - The size budgets of the agent manual: `AGENTS.md` 17,000 bytes, `process/client.md` 4,600.
- **Maps: graphs for ideas, questions and decisions.** Spec §3.2, §3.4, §3.5, §5.6, §7.3, §7.4, §7.5, Appendix A.1; docs/user
  *concepts*, *subgraphs*, *file-formats*. A graph with `kind: map` holds `idea` nodes with a status and links to what
  they became. It is never compiled: maps are left out of the compile snapshot, and compiling one is refused. New
  problems: `map-mix`, `map-link-missing`, `map-invalid-field`. Every other graph is read, written and checked as
  before, also in a project with a node type of its own called `idea`.
- **The agent can change graphs with operations** instead of rewriting YAML (the same request: "also workihg with graphs and
  subgraphs should be the default modus operanti"). Spec §3.5 *Graph edits* (new), §5.4, §5.5, §6.1, §6.5, §7.2; docs/user *agent*.
  - `edit --file F` / `edit --ops JSON` of the python client (now 0.4.0), the MCP tool `edit_graphs` and `POST /api/graphs/edit` take a
    batch: add, change, rename, remove and wire nodes, make, rename and delete graphs, move nodes into a subgraph. The batch is
    applied as a whole or not at all, never while a save or a compile snapshot runs, and never when it would add an error.
  - halugraph adds the ports, writes both ends of every wire, updates the nodes that call a changed graph and finds a place for new
    nodes; nodes that are there do not move. The log says in one line what changed.
  - The editor shows a change of several files at once, when all of them are read.
  - An existing project gets the MCP tool with this version and keeps its client.
- **The agent draws what you say as graphs with subgraphs, without being asked** (the same request). Spec §2.3, §6.2, §6.6, §7.5;
  docs/user *agent*, *concepts*, *subgraphs*, *file-formats*, *git-and-history*.
  - What the app should be or do goes into the main graph, with a subgraph for each part that has its own name. A question or
    small talk changes nothing. The agent asks before it removes, rebuilds, splits or tidies what it did not add.
  - Ideas, decisions and open questions go into the map `maps/main`, by itself only where the conversation is stored: a map
    repeats what you said in a file that is committed.
  - "Only change graphs when I ask" turns it off. **Ask agent to fix**, a review, and a message you leave out of the stored
    conversation change graphs only when they ask for it, as before.
  - New projects get `process/graphs.md` with the rules and the operations, and an `AGENTS.md` that points to it. **Existing
    projects draw by default too**, and none of their files changes: the agent gets the rules with each message, also with an
    older command-line client, which edits the YAML.
  - The quick prompt *Plan it with me* now draws while you talk instead of only suggesting graphs.
  - The comment in the main graph of new projects starts with telling the AI what to make.
  - A graph whose ports change, change back, or are undone keeps the wires of the graphs that use it. Wires that go for good are
    reported to the agent (`wires-removed`), and so are YAML comments that an edit removes (`comments-removed`).
- **Every change the agent makes to your graphs is a card in the conversation, with Show, Undo and Save** (the same request).
  Spec §3.5, §5.4, §5.5 *Graph changes* (new), §6.2, §6.4, §7.1, §7.2, §7.3, §7.5, §7.7; docs/user *agent*, *editor*,
  *git-and-history*, *subgraphs*, *keyboard-and-mouse*.
  - **Undo** takes back that change and keeps what was done since. Where both do not fit, nothing is written and the card says
    so. An undo can be undone, several changes for one message can be undone together, and the agent's next message, and the
    answer to its next edit, say what was undone. The last 50 changes can be undone until halugraph restarts. New route `POST /api/graph-changes/undo`, for the
    user only.
  - **On the canvas** the changed nodes glow for a moment. The editor follows the agent to the graph it changes, but not while
    you work; **View → Follow the agent** turns that off.
  - **Subgraphs:** the toolbar shows the path to a graph and the places that use it. `Ctrl+↓` opens the selected subgraph,
    `Ctrl+↑` goes back up.
  - **The Save button has a ring** while changes are in the files but not committed. A save says what the agent changed
    in its commit message when you give none.
- **A save never replaces a newer file silently.** Spec §5.4, §5.5, §7.2, §7.7; docs/user *agent*, *file-formats*,
  *troubleshooting*. Until now a save sent before the page heard that the agent had changed a file overwrote the agent's
  change without a word.
  - A save now says which file versions it is based on (`SaveRequest.base`). If one changed since, the server writes nothing
    and answers 409 `stale`. A request without `base` saves as before.
  - The agent's change is merged into your unsaved edits of the same graph when both fit, as one undo step with a
    notification. When both changed the same thing you choose, as before; node types are not merged.
  - Deleting or renaming a graph whose file changed asks **Delete anyway** or **Keep it**, and a project setting changed on
    both sides asks as well. **Stop halugraph** and **Restart workspace** ask before they save over a change.
  - The agent's change also gets the new names of graphs and node types you renamed and have not saved yet.
  - YAML typed in the Source view is merged with what changed in the graph meanwhile instead of replacing it, and you are
    asked when both do not fit. Text that is not applied yet is still there after the graph was hidden or closed.
  - The question about a change on disk comes back after **Cancel**, and stays, when no editor on screen shows it.
- **View → Simple view: only the conversation, and beside it what you ask for.** Spec §7.1, §7.2, §7.7, §11.1; docs/user
  *editor*. A small top bar shows and hides the graph and the Preview; the first build shows the Preview by itself. **Full
  editor** brings the panels back as they were. The choice is remembered per project and browser. Terminals keep running while they are out of sight.
- **A new project opens in the chat, with a guide** (asked for on 2026-12-29: "extend the tutorial to be ai-first, chat frirst, then
  showing the complexity"). Spec §6.2, §7.1, §7.2, §7.7, §7.8; docs/user *index*, *getting-started*, *editor*, *troubleshooting*.
  - A new project shows one message box and a card that leads from your first message over choosing an AI, its questions and the
    first build to the graph, Compile, the Preview's builds and the full editor. The card is fixed text, says that it is not the AI,
    and sends nothing for you.
  - **Help → Tutorial** starts this guide in any project. The 13-step tour is now **Help → Hands-on tour**.
  - Projects that have something in them, and those this browser had open in the full editor, open as before. Whoever finished or
    declined the tutorial gets no guide. The same on halugraph.com.
  - The guide started from the full editor goes back there when it ends, unless you press **Stay in the simple view**.
  - A main graph whose App text or comment you changed is not a new project any more.
  - While no graph is shown, the agent answers in plain words and builds when you say what to make or change.
- **The simple view is one chat** (asked for on 2026-12-29: "initially we should have an input box and a signal chat"). Spec
  §7.5, §7.6, §11.1; docs/user *editor*, *agent*, *troubleshooting*. An empty conversation is a question and a message box in the
  middle. Starting an agent happens in the conversation, and its terminal goes away once it is connected. The agent's questions
  are cards in the conversation instead of dialogs, and its notifications make no second message in the corner. halugraph's own
  lines are left out, except problems and changes to the graphs. One line says what the agent is doing, also when it has been
  quiet for a while. An agent you started in a terminal of your own is never called gone. After a reload, an agent that still waits
  for its first answer shows its terminal again. **How to connect** opens the choice of agents, and a compile without an agent does
  too, with one message and no shell command. A message that no AI had answered when halugraph was stopped comes with
  **Send again**, when the conversation is stored. In every view a compile card has **Cancel compile** and **Open the app**.
- **Compile cards start small** (asked for on 2026-12-29: "the compile main badge takes too much space and it is not
  clearly visible. maybe have it collapse by default with an expand widget?"). Spec §7.5; docs/user *agent*. A bold
  title, the state and the duration, a thicker bar and the newest update on one line, on a stronger background; the
  title with its arrow expands the card to everything it had before and more.

- **The release's editor screenshot shows a conversation**, not the text that this server cannot open a terminal. The
  script puts a ready agent and a short example conversation into the page only. Spec §13.14.

### Follow-ups after the first deployment

- **halugraph AI on halugraph.com: Gemini for OpenCode, paid for by the site, with daily budgets** (asked for on
  2026-10-11: "have halugraph server have a real gemini key with a fixed budget per user per day, and a total per day
  cap. then we could provide this as a "auto mode" in addition to "bring your own AI""; the owner's decisions the same
  day: an access option like publishing's but on by default, $5 per user and $15 in all per day by default with the
  per-user amount in the config and 0 turning it off, `gemini-3.8-flash` with medium thinking, the name lower case,
  a stop with a message when a budget is used up; ornio's `cloud.yaml` says `daily_usd_total: 8` because the owner
  stays on Google's Tier 1, which caps the billing account at $250 a month, and ships only today's prices — $0.75 in,
  $3.75 out, $0.075 cached per 1M tokens, read on Google's pricing page on 2026-10-11 — so Google's 2027-01-01 prices
  are added by hand before then). Spec §13.17 (new), the status note, §5.4 (`GET /api/agents/available`'s `modelHint`
  / `halugraphAi`, `POST /api/agents/launch`'s `ai`), §7.1 and §13.6 (the storage key `halugraph.launcher.ai.v1`),
  §11.1, §11.3, §11.6, §13 (invariants 2 and 4), §13.1 (the broker and its control protocol), §13.3 (`ai_daily_usd`),
  §13.4, §13.9, §13.10, §13.11, §13.12, Appendix A.5 (`cloud-ai-*`); DEPLOY.md, the runbook ("halugraph AI"),
  docs/user *cloud* (a section "halugraph AI", the sign-in, the idle stop, privacy) and *terminal-and-agents*. A
  separate service, `halugraph-ai.service` (user `halugraph-ai`, not in group `halugraph`), holds Google's key — the
  gateway never handles model traffic and its unit does not change. Each workspace reaches the broker only through its
  own unix socket in wsd's run folder (`ai/`, made by wsd — owned by user `halugraph-ai` with the workspace's gid,
  0710, so no other host account reaches the socket; wsd's folder is now 0751 and its `ws/` 0711, also from
  `/etc/tmpfiles.d/halugraph.conf`) through the supervisor's byte forwarder on `127.0.0.1:7078`, with a key derived
  from the workspace's per-start key. The supervisor writes OpenCode's config and a fail-closed launcher,
  `/tmp/halugraph-ai/opencode` (`OPENCODE_CONFIG_CONTENT` pins the provider, so a project's `opencode.json` cannot
  redirect it); the Agent panel's *Model for OpenCode* offers **halugraph AI** next to **Your own AI**, and a first
  start is always from that card, where it says project files go to Google. The broker scans every request without
  parsing it whole (an allow-list per position, keys compared decoded, at most 64 top-level members; about 40 ms of
  its own CPU at worst, never the gateway's), rewrites it (thinking medium, no Google-side tools), reserves a sound
  upper bound of its cost on disk before forwarding, settles on Google's usage, and stops at the budgets with texts
  OpenCode does not retry — Google's own refusal texts that OpenCode 1.18.34 would retry or compact on are replaced.
  Sound and video reach Gemini only once OpenCode passes them (1.18.34 sends text, pictures and PDFs). Operators: the
  new unit, user and group, `ai:` in cloud.yaml, the `gemini-api-key` credential, the tmpfiles snippet and the
  release's wsd unit (DEPLOY.md; the owner's root steps, runbook "halugraph AI", with Google's key restriction, a
  spend cap and the IPv6 check `ip -6 route show default` first); `release.sh` restarts the broker where it is
  enabled, notes changed drop-ins and the tmpfiles snippet, and refuses a rollback that would leave an enabled broker
  without `ai-broker`. `halugraph-cloud ai usage` shows a day's use (read-only); doctor gains eight halugraph AI
  checks. Tests never reach Google: a fake Gemini only — `halugraph-cloud dev` shows halugraph AI with it; the opt-in
  run of a real OpenCode against the fake (`src/cloud/integration/aiOpencode.test.ts`) has not run yet (no OpenCode
  on the build machine): §13.12 lists it with the facts the owner's first trial records. A design with a critique
  round (three critics, 56 findings settled) and the owner's answers; a foundation, eight builders in parallel and an
  integrator; four decisions of the lead (the socket folder closed to other host accounts, Google texts that would
  make OpenCode retry replaced, the control line sized for 10 000 workspaces, the wsd unit's comment); five verifiers
  in private copies (the 82 planned mutations and their own probes as 256 runs, the 49 survivors either named
  equivalent or killed by new tests, a security review, a spec / docs check); a fixer (61 items, test-first,
  mutation-checked); a re-verifier; a last round (a load-robust timing test, the event outbox's bound, one more
  mutant, every reference pointed at the spec).

- **Workspaces: the uplink cap without IFB; doctor's module check without the false alarm** (asked for on 2026-10-02:
  "limit each workspace to 100 mbps downlink and 50 mbps uplink (the line is 1000 mbps / 500 mbps)"; on 2026-10-03:
  "for the connection limits, configure them to 100 mbps down/5 mbps up", then "hmm raise it again back to 20 mbps" —
  ornio's Tegra kernel has no IFB, so the 2026-10-03 release shipped only the downlink cap; this change makes 20 up
  possible). Spec §13.1, §13.4 (Network speed, the `docker run` block), §13.9, §13.11, §13.12; DEPLOY.md, the runbook
  ("The uplink cap"), `src/cloud/wsd/README.md`, docs/user *cloud*; `deploy/ornio/cloud.yaml` ships `net_up_mbit: 20`
  (the live file changes only through the owner's rollout steps). wsd now caps a workspace's uplink on the workspace
  container's own `eth0`, inside its network namespace (`nsenter --net=<Docker's SandboxKey>` running the host's `tc`):
  the same HTB + fq_codel tree as the downlink, its unlimited class for traffic to the bridge's address. The IFB
  `hlgup<n>`, the bridge's ingress redirect and the `sch_ingress` / `act_mirred` / `ifb` modules are gone
  (*Workspaces: blocked host names and bandwidth caps*, below, keeps the history), so a kernel without IFB — ornio's
  6.8-tegra — can cap the uplink: the owner's 100 down / 20 up. Before wsd enters a namespace it proves it is that
  workspace's (only a key of Docker's shape; a namespace other than wsd's and init's own; every other link down; `eth0`
  holding the container's address and peered with the bridge's only port); every check inspects the container again.
  The uplink is installed after the container started and before `ensure_workspace` answers (fail closed; a failed
  start's cleanup removes its key first). In that window only the supervisor runs: the container's command is now
  absolute (`/usr/local/bin/node /opt/halugraph/bin/halugraph-cloud.js workspace …` — the image's `PATH` starts with
  the user's `~/.local/bin`, where a `halugraph-cloud` or `node` of theirs used to be found first;
  `scripts/build.test.ts` pins that the supervisor's start loads nothing from the user's home), `status` hides a start
  under way and lists a capped workspace only once this wsd has seen its caps in place (waiting ≤ 10 s for its first
  round, which now begins before wsd's sockets open), and a stopping wsd lets starts in flight finish (≤ 5 min; new
  ones are answered busy). A running workspace that `ensure_workspace` would reuse is checked (repaired, else started
  again); the 60 s round checks both directions (the uplink while the container runs); `neverUsedProblems` flags a
  restart policy other than `no`; an uplink cap with `docker.runtime: runsc` is refused (a runsc host that ran one
  through the IFB removes `net_up_mbit` before upgrading). doctor: `net-modules` checks only what the configured caps
  need — cloud.yaml's limits, the ACL's overrides (newly), the running workspaces' labels: `sch_htb`, `sch_fq_codel`,
  `cls_u32`, and for an uplink cap `nsenter`, runc, `accept_source_route = 0` and a `docker.dns` off the host's
  loopback — so ornio's ifb false alarm is gone; `net-limits` checks each running workspace's container too, warns per
  direction when a workspace started before a cap, and warns (not fails) while a start is still installing its
  uplink; `probe:net-limits` installs both trees on the probe workspace (the uplink inside its target container).
  `release.sh --rollback` refuses a release that caps the uplink through an IFB (its bundle names `hlgup`) while
  `net_up_mbit` is set (cloud.yaml's `limits` or an ACL entry; an ACL it cannot read refuses too). Rollout on ornio
  (the owner's commands, runbook "The uplink cap"): doctor's probe must pass, then `net_up_mbit: 20`, restart wsd and
  the gateway, a test start; running workspaces get the cap at their next start (no forced stop:
  `workspaces stop --outdated --grace 10m` is the owner's call). A host that ran an IFB-era release with an uplink cap
  on a kernel with IFB keeps an idle `hlgup<n>` per workspace started then (the new wsd removes the bridge's redirect
  in its first round): `sudo ip link del hlgup<n>` afterwards; ornio never had one. `net.real.test.ts`: the uplink
  inside a real container measured (60 / 20 Mbit/s), the proof's refusals read-only on a real kernel, every command
  through a guard runner that refuses any change to the host's own interfaces, the workspace's own attempt to delete
  its qdisc refused. A design with a critique round (25 findings settled), six builders in parallel, an integrator, a
  verifier (the 59 planned mutations run as 92 variants, every one red after the fixes, plus 8 probes of its own, two
  of them equivalent mutants), five fixes, test-first and mutation-checked: two test gaps — the fresh start's
  `capsInPlace` barrier, the probe's default `netNeeded` —, the rollout's journal check that also matched wsd's own
  stopping lines, test workspace numbers that could pass 999999 or collide within a run, the unreadable-ACL refusal
  named in the rollback docs; a re-verifier. Not run here:
  `net.real.test.ts`, `docker.real.test.ts` and doctor's probe on ornio (root, Docker; the owner's approval).

- **The docs say what is live on halugraph.com; the plugin seed's one exemption is accepted.** The owner accepted the
  licence check's one exemption on 2026-10-09: `anthropics/skills`' `.claude-plugin/marketplace.json`, the one file in
  the seed without a licence, which Claude Code needs to register the marketplace (*halugraph.com: Claude Code's plugins
  built into the workspace image*, below, was written while the decision was still open). Spec §13.4, DEPLOY.md, the
  runbook, the image README, `src/cloud/wsd/README.md` and the Dockerfile's, the seed script's and the check's comments
  say so, and `src/cloud/wsd/workspaceImage.test.ts` checks that none still calls it pending. DEPLOY.md lists the
  releases on ornio, each named `<version>-<sha7>`: `0.1.0-de9c6fb` (2026-10-02: the first deployment of cloud mode —
  password sign-in, the Cloudflare proxy, previews on `*.halugraph.com`), `0.1.0-3f75389` (2026-10-03: published sites
  on halugraph.cc, project archives, the network caps), `0.1.0-547ebb3` (2026-10-03: the first release with the desktop
  packages, signed by the owner, key id `6173ea065d7af2a0`) and `0.1.0-ff92939` (2026-10-09: agent compiles, the
  template's plugins and halugraph's skills, Claude Code's plugin seed in the workspace image, bash in workspace
  terminals, Featured works — nothing is pinned yet, so `https://halugraph.cc/` still redirects —, the homepage and
  sign-in fixes). The spec's status note and the headings of §13, §13.13, §13.15, §13.16 and §14, README.md and
  PROCESS.md's milestone table name the release each went live in instead of a pending first deployment;
  `src/shared/README.md` names the owner's key in `RELEASE_KEYS`. §13.12 has nothing measured recorded yet, and says so.

- **halugraph.com: the front page also when signed in; Sign in only signs in** (asked for: "halugraph.com should
  display the homepage (with the sign in button) even when logged in. Sign in shouldn't display the installation
  instructions, only the sign in. Sign in should redirect to your account if signed on."). Spec §13.2, §13.3 (*Already
  signed in*, Password sign-in), §13.11, §13.14 (What is public, The landing page, The sign-in page, Downloads), §14.8,
  §14.10; docs/user *cloud* (Signing in, Password sign-in); the runbook's manual checklist.
  - **`/`** answers the landing page to everyone — signed out, signed in, a session the ACL no longer admits, a forged
    cookie —, never a redirect (it was a 302 to `/<login>/` for a signed-in browser). It is answered before the session
    is read, like the public files: the same bytes for every visitor, `no-store` as before. Visiting only `/` no longer
    counts as session activity (the 72-hour idle expiry); the dashboard and project pages still do.
  - **`/_/signin`** (`auth: password`) shows only the sign-in card, with Login focused again: no downloads card, no
    *or*, and no `#hlg-downloads` data block (the landing page and `/_/download` keep the downloads; the dashboard and
    admin pages keep the block, for the Workspace card's *Run halugraph on your computer*). `Downloads.tsx` keeps only
    `readDownloadsBlock` and `DOWNLOAD_LINK_TEXT`; `DownloadsCard` is gone.
  - **Sign in at a signed-in browser** (a session whose user the ACL admits) goes to the account: 302 with `no-store`,
    `no-referrer` and nosniff, no audit line, before the rate limit.
    - `auth: password`: `GET` / `HEAD` `/_/auth/login` and `/_/signin` → `signedInLocation(return)` (new in
      `loginRecords.ts`: the validated return, `/` → `/<login>/` — where a completed sign-in goes; the password route
      uses it too).
    - `auth: github`: only no return, an empty one or `/` (the landing page's button, the refusal pages' *Sign in
      again*) → `/<login>/`, without a login record, cookie or GitHub round trip. Any other return still starts the
      GitHub login, because the dashboard's one-click re-authorization (a fresh GitHub token after 8 hours) is a
      sign-in link that names its return.
    - The GitHub callback answers its login record's return as kept (validated once, at the start: `safeReturnPath`
      limits its input, not its output — a review found a second pass would drop a long non-ASCII return).
    - Another person at a signed-in browser signs out first.
  - Tests: `server.test.ts` (the landing page for everyone, its bytes and headers signed in, no session read; the
    sign-in page without the block; `/_/signin` signed in → the account, open-redirect returns, a removed user),
    `routes.test.ts` / `passwordRoutes.test.ts` / `loginRecords.test.ts` (both modes, the re-authorization returns,
    no login token taken, the callback's long return), `integration/login.test.ts` / `password.test.ts`,
    `SignInPage.test.tsx`, `Downloads.test.tsx`, the docs tests; e2e `cloud-login` / `cloud-password` (the landing page
    signs in, stays the landing page signed in, Sign in → the dashboard) and `cloud-downloads`; the e2e helper
    `cloud.signIn` now fails at once at an already-signed-in browser ("sign out first") instead of timing out.
    `scripts/screenshots-cloud.mjs`: the sign-in scene runs with downloads and fails if they appear.

- **Featured works on halugraph.cc** (asked for: "proceed with featured" — administrators pin published works to the
  publish domain's apex, the owner's answers of 2026-10-09 in the design; "keep approval after republish"). Spec
  §13.16 (new), §13.3, §13.10, §13.12, §13.13, §13.14, Appendix A; DEPLOY.md, the runbook, docs/user *cloud*.
  - **Visitors** of `https://halugraph.cc/` see the Featured page while at least one pinned work can be shown (else the
    302 to halugraph.com as before; `www.` stays a 302): the first pin fills the screen and starts by itself (with
    reduced motion: its poster and a start button), pins 2–5 two per row, 6 and later three per row, 16:9 cards that
    start on a click over the build's link-preview picture — or a text card with the work's name, description and
    artist. Every item has ⓘ (title, "by <name> (<login>)", homepage, description, date, its own address) and ⛶ (full
    screen, a full-window fallback on iPhone); only one work runs at a time, the hero goes back to its poster.
  - **Artists:** the dashboard's **Artist profile** card — an **Artist name** (default: the GitHub name, else the
    login; names that look like halugraph or its staff are refused), a linked **Homepage** (`https://` only) and
    **Don't feature my works** (administrators can't pin, and turning it on unpins at once). A shown work's row and the
    Publish dialog say **Featured at halugraph.cc**; after a republish **Awaiting review at halugraph.cc**.
  - **Approval after a republish (the owner's decision):** a pin shows the one build an administrator approved. A
    republish keeps the pin in its place but hides it (state `changed`) until **Approve** on the admin page or
    `sites pin`. Approve always re-approves — also the build already approved, which renews the approval and clears
    *Artist profile changed since approved* (lead's call); moving never approves.
  - **Administrators:** the admin page's **Featured works** card (N shown of M, the states with their reasons, Approve,
    Move up / down / to…, Make hero, Unpin with Undo, the card picture as visitors see it, the size and the script
    hosts each work loads) and a **Pin** on every **Published sites** row and in the card's search; the host CLI
    `halugraph-cloud sites featured | pin | unpin`. A request made for pins that changed since the page loaded is
    refused (409 `pins-changed`), so a stale page never pins an unapproved build.
  - **Unpinned automatically, with a `featured-unpin` audit line**, never restored by a republish: unpublish, the
    trash, a quarantine, retire and block in the same locked write as the takedown (`featured.json` first); the owner's
    opt-out at once; an unpublished site after 10 minutes (at once when it comes back republished); a project gone,
    access lost, a login no longer allowed after 10 minutes (the admin card shows when). The sweep runs every 60 s.
  - **Safety:** the apex serves its own copy of each picture (`/_/featured/<hash>.<ext>`, `CDN-Cache-Control:
    no-store`; still PNG, JPEG or WebP ≤ 4 MiB, 100–4096 px; APNG and animated WebP refused), read lazily per build by
    a linear head scanner (4 at a time, a 2 s budget per page build, an LRU); the page's CSP allows only its own script
    by hash, with Trusted Types; the frames are sandboxed without forms, downloads or autoplay delegation;
    `Clear-Site-Data: "cookies"`. `featured.json` (`data_dir/sites/`, 0600, at most 1000 pins) that is damaged is
    contained: the apex redirects, pin routes answer 503 `featured-unavailable`, the sites are served as before.
  - **Config, API:** `publishing.max_featured` (default 50, 0–200; 0 turns the page off and keeps the pins). New
    routes `POST /_/api/artist`, `POST /_/api/admin/users/<id>/sites/<project>/pin` / `unpin`, `GET …/card-picture`;
    new error codes; new audit events `featured-pin`, `featured-move`, `featured-unpin`, `artist-updated`; the profile
    fields `artistName`, `homepage`, `noFeature`, `artistUpdatedAt` — all additive. The doctor counts the pins and
    checks the apex page's headers (`e2e-publish-apex`). Local mode is unchanged.
  - **Deploying:** no vhost, systemd unit, Cloudflare or DNS change; never add a Cloudflare cache exception for the
    apex or `/_/featured/`. A rollback ignores `featured.json` and the artist fields (the apex redirects again) —
    remove a `publishing.max_featured` line first: an older gateway refuses the key.
  - Reviewed by five independent reviewers after the build (27 findings, all fixed with mutation-checked tests: a move
    of a pin removed meanwhile pinned the unapproved build; double clicks on Unpin / Move landed on the next pin; ⓘ
    reopened after a click; a lost `featured-unpin` line when the index write failed after `featured.json`; the admin's
    thumbnail of an older build; keyboard focus after pin actions, and more).
  - **Tests:** `src/shared/featured.test.ts` (names, homepages, text cleaning — seeded property tests, `cpuMs`
    budgets), `src/cloud/gateway/featuredFile.test.ts`, `sitesFeatured.test.ts`, `siteCard.test.ts`,
    `siteCards.test.ts`, `featuredView.test.ts`, `featuredSweep.test.ts`, `featuredRoutes.test.ts`,
    `featuredPage.test.ts` + `featuredPage.dom.test.ts`, `featuredHost.test.ts`, `fakeSites.test.ts`, the featured
    cases of `serverSites.test.ts`, `siteHost.test.ts`, `sitesCli.test.ts`, `auth/cli.test.ts`, `doctor.test.ts`,
    `auditEvents.test.ts`; `src/cloud/integration/featured.test.ts` (four users, real workspaces, a gateway restart,
    the graces on an offset clock); `src/dashboard/ArtistCard.test.tsx`, `FeaturedCard.test.tsx`, `AdminPage.test.tsx`;
    e2e `e2e/featured-page.spec.ts` (the page in Chromium: one live work, focus, ⓘ, full screen, refused pictures) and
    `e2e/cloud/cloud-featured.spec.ts` (an admin pins, approves, reorders, unpins and undoes; an owner unpublishes and
    opts out); screenshots `scripts/screenshots-featured.mjs` (74 pictures). Not measured here: the §13.12 rows and
    the runbook's *(featured)* checklist at the next release on ornio (with the owner's approval).

- **halugraph.com: terminal tabs start bash** (found while reviewing the plugins' image seed, below). A workspace
  container's environment named no `SHELL`, so by spec §11.2 its terminal tabs ran `/bin/sh -l` — dash — although
  docs/user *cloud* says they open bash and the workspace's own `passwd` gives the artist `/bin/bash`. wsd now sets
  `SHELL=/bin/bash` next to `HOME` (`src/cloud/wsd/docker.ts`, one constant with the `passwd` entry in `passwd.ts`), so
  a tab starts `bash -l`. In a new workspace's home (from `/etc/skel`, below) its `.profile` then sources Ubuntu's
  `.bashrc`: a coloured prompt, and a tab title that follows it (`artist@workspace: ~/projects/<name>`); an older home
  has no `.profile`, so bash reads only `/etc/profile` and `/etc/bash.bashrc`. Bash keeps typed commands in
  `~/.bash_history` (dash kept none). The agents run their commands in bash as before (Claude Code, Codex and OpenCode
  already found it); Claude Code's environment now names the shell. A workspace running during the release keeps its
  old environment until it restarts (**Restart workspace**). Spec §13.4, §13.12; the runbook's checklist; docs/user
  *cloud*. Tests: `src/cloud/wsd/docker.test.ts` (the environment against the `passwd` entry, the spec's `docker run`
  and §11.2's choice: `bash -l`), `workspaceImage.test.ts` (the spec's and the runbook's sentences), opt-in
  `docker.real.test.ts` on ornio (in the image: `$SHELL`, `getent passwd`, a login bash).

- **halugraph.com: Claude Code's plugins built into the workspace image** (the template plugins' second half; the
  owner's licence decision of 2026-10-08: only `frontend-design` and the eleven Apache-2.0 example skills, and the
  build fails on any licence but Apache-2.0 or MIT). Spec §2.1, §9.1, §13.4, §13.9, §13.11, §13.12; DEPLOY.md, the
  runbook, docs/user *Plugins and skills in your workspace*.
  - **The seed:** the image holds `/opt/claude-plugins`, a read-only Claude Code plugin seed with `frontend-design`
    (`anthropics/claude-plugins-official`) and `example-skills` with eleven skills (`anthropics/skills`) at the
    catalogue's pins (`versions.env` `CLAUDE_PLUGINS_OFFICIAL_COMMIT` / `CLAUDE_AGENT_SKILLS_COMMIT`, equal to
    `templates/claude-plugins-catalog.json`; 1.9 MB, 195 files), and sets `CLAUDE_CODE_PLUGIN_SEED_DIR` and
    `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`. A workspace's Claude Code loads both plugins from
    there, in new and older homes alike, and clones nothing into the home (measured with 2.1.287, the image's, and
    2.1.294). `marketplace update` of the two is refused (*seed-managed*); the version moves with a release.
  - **Left out:** `claude-security` (proprietary), the ten unlicensed stubs and the other official plugins; the
    document skills (proprietary) and `doc-coauthoring` (no licence; an empty folder stands in for it, so `/plugin`
    shows no error); canvas-design's fonts (SIL OFL), theme-factory's showcase PDF (it embeds GPL and Bitstream Vera
    fonts) and web-artifacts-builder's shadcn archive (no MIT notice inside). No byte of a left-out skill or plugin
    reaches the build host: the reserved-name adds use `--sparse .claude-plugin`, the step stops if an add fetched
    more than the manifest and the root's files, and each clone becomes a partial sparse clone of the pin without a
    remote (`deploy/workspace/claude-plugins-seed.sh`).
  - **The licence gate** (`deploy/workspace/claude-plugins-check.cjs --seed-only`, the build step's last command):
    every licence file is the whole canonical Apache-2.0 or MIT text, every file lies under one, `SKILL.md` and
    `plugin.json` licence fields agree, every file is allowlisted and byte-identical to the pin, the stores hold no
    other blob, the registries are exactly the catalogue. One file without a licence ships: `anthropics/skills`'
    `.claude-plugin/marketplace.json` (2 KB of metadata Claude Code needs to load `example-skills`), exempt by
    name — the owner's call is still open.
  - **The release smoke** runs the check: two offline `claude -p` sessions against a local stub (never a model),
    with and without `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`, must load both plugins from the seed and list 20 skills —
    `claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)`. The smoke container is stopped after
    `SMOKE_LIMIT` (900 s). `release.sh` step 1 requires both plugin pins as commits, or both `none`: the escape
    hatch (no seed, the release still ships).
  - **New homes get `/etc/skel`** (found on the way): every halugraph.com home is the root of a new ext4 volume, and
    its `lost+found` made the supervisor treat it as used, so no home got the skeleton since the first deployment.
    A home holding only `lost+found` now counts as empty: a new workspace gets Ubuntu's `.bashrc`, `.profile` and
    `.bash_logout` (a terminal's login shell reads `.profile`) and the plugins' registry. Existing homes are
    unchanged.
  - **In a workspace:** another plugin kept in the official catalogue itself stops with *Source path does not exist*;
    `document-skills` installs but fails to load — `claude plugin uninstall document-skills@anthropic-agent-skills`
    (docs/user *cloud*, *troubleshooting*).
  - **Tests:** `src/cloud/wsd/claudePluginsSeed.test.ts` runs the seed script and the check against fixture
    upstreams and a fake `claude` (every refusal, licence near-misses, what the adds fetched, hung or escaping
    sessions); its opt-in builds the real seed with the image's Claude Code and runs real sessions offline against a
    stub. Not measured here: Ubuntu 24.04's git in the image build, the root-owned seed read as `nobody`, the real
    image — at the next release on ornio (with the owner's approval).

- **Ask the agent to change something and compile** (asked for: "a feature so that the agent can initiate compiles
  (so the user eg, can ask it to change something in the graph and compile)"). Spec §5.4, §5.6 *Compiles the agent
  requests*, §6.1, §6.2, §6.5, §7.2, §7.5, §7.6, §13.5; docs/user *Asking the agent to compile*.
  - "Add a reverb after the filter and compile" now ends with a build: the agent edits the graph, runs `validate`
    and requests the compile — `halugraph-client compile request [--graph G] [--reason R]` (client 0.2.0; it waits
    at most 100 s, below the agents' 2-minute shell limit), the MCP tool `compile_request` (26 tools),
    `POST /api/compile/request`. Only while it handles a message the artist **typed** (its turn; the answer to a
    question it asked then reopens the turn), at most 4 per message. Refused (409) while it works on a compile, for
    **Ask agent to fix** (Problems) and the Inspector's empty-box review (messages now carry `origin: 'problems' |
    'review'`), and outside a turn; a graph without an App node → 400. The texts say: only when the message asks
    for a compile or a build of the app (not "build me a node"), only for errors the change caused, and when in
    doubt, don't. The server checks the turn, not the words: a guard rail for a well-behaved agent, not a security
    boundary.
  - The answer comes at once; the agent replies, sets Ready and gets the ordinary `compile` event from its next
    `wait` (`process/compile.md` is unchanged). The snapshot is the files on disk — the last save plus the agent's
    edits — and nothing is committed. A newer request replaces the agent's undelivered compiles of that graph and
    an F5 the artist pressed during the same turn (`replaced by compile <id>`), so two requests, a retry or F5
    while the agent edits give one build. An event that never reached the agent goes back to the queue only while
    its compile is still queued.
  - In each window: with no unsaved edits, an info toast *The agent requested a compile of "<graph>"* with the
    reason, `For: “<first line of the message>”` and **Cancel compile**; with unsaved edits, a warning that stays
    (*Compile <id> leaves out your unsaved changes*, with the list) and **Save and compile again** / **Keep it**,
    changed in place when the compile ends (*… was built without your unsaved changes*, or *… failed; it did not
    include your unsaved changes*) or closed. Lasting warnings are pushed out of the toast stack only above five
    (the bell keeps them); a toast whose focused action goes away hides again; a relabelled action keeps the
    keyboard focus. An **Agent** chip in the Compiles panel and on the compile card (tooltip: the reason and the
    message).
  - Older projects: an agent on MCP gets the capability at once (its `message` text adds one sentence when the
    project's AGENTS.md predates it, none when there is no AGENTS.md); an agent on an older command-line client
    (before 0.2.0, no `request`) keeps asking for F5. New projects: AGENTS.md §5 and `process/client.md` say when
    to request one.
  - Hosted: the agent's requests reach the project server without the gateway, so the gateway pushes the disk state
    to the workspace (`PUT /control/disk` → a private `disk.json` on the workspace's /tmp); a full volume or a host
    low on disk → 507 with the gateway's texts, else a `statfs` fallback. **Release note:** a workspace started
    with an older image has no `PUT /control/disk`: the gateway skips the disk push (logged once) and that
    workspace's agent compile requests see the volume through statfs only, without the host's low-disk rule, until
    it restarts.
  - `POST /api/agent/message` answers 403 on the agent socket / pipe: messages to the agent come from the halugraph
    window.
  - **Windows package budgets 3.8 → 3.9 MB** (spec §14.1, `PACKAGE_BUDGETS`): the Windows archive was 648 bytes
    under 3.8 MB before this change and 11.7 KB over it after (`cli.mjs` +5 KB, `ui/` +4 KB gzipped); about 90 KB
    are left. Leaving out the bundled ConPTY (§14.12) remains the way to real headroom.
  - Not in this version: a setting or a "Send and compile" button, compiles on the agent's own initiative, the
    agent cancelling or deleting compiles, Antigravity (not supported yet). Not tried with real models: the wip
    build's README lists messages that should and should not compile, for the owner's check (M8). Tests: unit
    (`agentCompile.test.ts`, `projectManual.test.ts`, bridge / compiles / store / instructions / MCP tools and
    sessions / client / toasts / UI), the cloud integration test `agentCompileDisk.test.ts`,
    `e2e/agent-requested-compile.spec.ts` (11) and `e2e/mcp-requested-compile.spec.ts` (3); not yet run on real
    Windows (the build machine has none).
  - **Fixed:** a compile's snapshot is taken under the save lock: a save that landed during the copy could leave it
    half old, half new, and an attachment clean-up could remove a file the snapshot was about to copy (the clean-up
    now answers 409 `<file> is being copied into compile <id>`; this applies to F5 too). Cancelling a compile
    withdraws its queued event at once: an agent that called `wait` during the cancel could still get the cancelled
    compile.

- **OpenCode refuses the same installs and model calls as Claude Code** (the plugins design's follow-up). In the
  template's `opencode.json`, `npm install *` and `npm exec *` were allowed, so 13 of 35 measured spellings ran
  without asking: global npm installs in seven flag forms, `cd agents && npm install -g`, Playwright browser
  downloads. OpenCode 1.18.34 takes the last matching rule (measured with the real CLI and a fake model), so 25 deny
  rules now follow every allow: global npm installs, browser downloads, pip / uv / pipx, `claude -p`, `codex exec` /
  `codex e`, `opencode run`. All 35 are refused at once, and the compile procedure's commands still run unasked.
  Spec §6.5's literal, §2.1, §11.10; `process/compile.md` §8 and `process/agent-opencode.md` say so. Like Claude
  Code's, these rules are a guard rail for the usual spellings, not a sandbox. The opt-in OpenCode tests keep their
  temp files in the test world.

- **Template plugins and halugraph's own skills** (asked for: "can you also pre-setup relevant plugins in the
  template's .claude/settings.json? like frontend-design and others related to multimedia art"; the owner: "our own
  skills but also example-skills"). New projects only; spec §2, §2.1, §5, §8, §11, A.3.
  - **Plugins:** `.claude/settings.json` turns on Claude Code's `frontend-design` (official marketplace) and
    Anthropic's `example-skills` (the `anthropics/skills` marketplace, declared in `extraKnownMarketplaces`).
    halugraph's terminals set `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1`, so the first session in a new (untrusted) folder
    already loads them (measured with Claude Code 2.1.294). halugraph.com's image carries them from the next release
    (*halugraph.com: Claude Code's plugins built into the workspace image*, above).
  - **Eight halugraph skills** for Claude Code, OpenCode (`.claude/skills/`) and Codex (`.codex/skills/`, the same
    bytes): `hlg-web-audio`, `hlg-audio-reactive`, `hlg-shaders`, `hlg-three`, `hlg-generative-art`,
    `hlg-web-midi`, `hlg-capture`, `hlg-render-performance` (about 61 KB; every TypeScript snippet type-checks, and
    the scheduler, band, quality, recording and colour helpers run in the tests).
  - **Bounds:** `process/compile.md` gains §8 *Skills* (which skill for which module, one deliverable, no CDN, no
    global / Python installs or browser downloads, the artist's look, the graph is the brief, testing is Step 11's,
    no generated pictures or model calls; the example skills' role: algorithmic-art and canvas-design give ideas only,
    webapp-testing is replaced by Step 11, brand-guidelines never applies). The settings deny global npm installs,
    browser downloads, pip / uv / pipx, another agent's print mode (`claude -p`, `codex exec` / `codex e`,
    `opencode run`) and reading the example skills' own files (36 deny rules, measured: refused at once, also in
    auto mode; the allow list is unchanged).
  - **Build check:** after a succeeded compile, the build's `index.html` and CSS are scanned for scripts,
    stylesheets, fonts and files loaded from another site (`<script src>`, import maps, inline module imports,
    `<link>`, `@import`, `url()`, `image-set()`, `<base href>`); each adds an `external-load` warning (at most 20
    plus one). Linear time, bounded reading (256 KiB per file, 512 KiB in all).
  - **Save never commits Claude Code's personal files** (`.claude/settings.local.json`, `CLAUDE.local.md`): their
    content stays out of every commit, also in older projects (the server adds them to `.git/info/exclude`), while
    a `git rm --cached` of one is committed. A nested project (inside a bigger repository) now commits through a
    temporary index while holding the repository's index lock, so a concurrent commit is refused instead of lost;
    a lock is never removed automatically (a save that cannot get it names the file and who holds it).
  - **Tests** never reach a model or the user's accounts: the real `claude` runs against a fake API with an
    environment built from an allow list, a scratch home and tool folders, recording stand-ins for the denied
    programs, and an empty network namespace (bwrap) on Linux. Codex and OpenCode listing checks ran with scratch
    installs; no Windows run. Still to do: one real-model compile by the owner before release; the image seed
    (commit B) came after the owner's licence decision (above); OpenCode deny rules as a follow-up.

- **Agent manual: AGENTS.md is the loop plus an index; client table and per-agent notes in process/** (asked for:
  "maybe split out agents.md to more md files and use it as an index?"). New projects only; spec §2.3.
  - `AGENTS.md` goes from 19,569 to 15,015 bytes (budget 15,500). It keeps the whole compile loop and every
    loop-safety rule, all 13 numbered sections (server texts and the relay cite them), and an index of the other
    files. A general rule joins §2: a `wait` that comes back unfinished is still the one wait.
  - New: `process/client.md` (the client's commands and flags), and notes per agent in
    `process/agent-{claude-code,opencode,codex}.md` ("lead agent only"; no loop commands). Claude Code loads its notes
    through a second import in `CLAUDE.md`, OpenCode through `instructions` in `opencode.json`; Codex is pointed to
    them by §12.
  - Five rules that had lived only in AGENTS.md moved to where the agent needs them (`compile.md` Steps 1, 2 and
    10, `client.md`), and the client's `--help` names `process/client.md`.
  - Old projects keep their manual; `halugraph init` adding a missing `CLAUDE.md` / `opencode.json` next to it is
    safe (tested against the manuals of d40f3a4 and 34c5c1d). The zip feature's known agent files include the new
    ones.
  - Tests: `templates/manual.test.ts`, and the opt-in `templates/manual-load.test.ts` (the real CLI against a fake
    API in an empty network namespace, a scratch home; Claude Code 2.1.294 checked: the main request, a subagent and
    a resumed session after `/compact` each carry the manual and its notes). Codex and OpenCode load cases are
    written but were not run (not installed on the build machine); no Windows run.

- **The main area stays when its last tab closes, with a VS Code-style placeholder** (asked for: "when the user
  closes the last 'main area' tab, it shouldn't collapse the area but instead have a placeholder like vscode"). Spec
  §7.1 "The main area".
  - Closing the last tab, dragging it into another group or onto an edge, floating it, or Shift+pressing the area
    keeps the area in its place at its size; a reload keeps it too. Before, dockview removed the empty group and the
    Problems group filled the middle column.
  - The placeholder: the faint halugraph mark and the commands Show all commands, Go to graph or node type, Open main
    graph, New graph, Compile (when there is a main graph), Toggle terminal and Welcome page, each with its key from
    the command registry; clickable and reachable with Tab. What they open lands in the area, as does a graph or node
    type dropped on it. The empty area hides its tab strip, as VS Code does; at small sizes the mark and the last rows
    drop out.
  - Layouts saved by older versions without a main area get one back above the bottom group at its default height.
  - `dockview-react` is pinned to 8.3.1, and `dockview` / `dockview-core` through `overrides`: the area wraps three
    of dockview's methods (`src/ui/layout/mainArea.ts`).

- **Fix: Ctrl+Shift+C copies in a terminal running Claude Code** (reported: "in the terminal ctrl+shift+c doesn't
  copy. +v pastes"). The shell was never the problem; programs that take the mouse were. Claude Code's full-screen
  view (which it chooses by itself) tracks every mouse move and copies its own selection on select with OSC 52,
  which xterm.js ignores, so that copy was lost; and a Shift+drag selection was cleared by the next reported mouse
  move before Ctrl+Shift+C. Now:
  - A program's OSC 52 copy reaches the clipboard, but only while its terminal has the keyboard in a focused window,
    never from output replayed after a reload. A program never reads the clipboard (a query is not answered), and an
    empty or malformed request never clears it.
  - While a Shift+drag selection stands, mouse moves without a button are not passed to the program, so
    Ctrl+Shift+C still has the selection; a click, a key or the copy ends it. On macOS Option+drag selects.
  - A copy the browser refuses shows a message instead of failing silently.
  - Tested in Chromium, Firefox and WebKit (`e2e/terminal-clipboard.spec.ts`, with a small mouse program standing
    in for Claude Code). Docs: spec §11 Clipboard, `docs/user/terminal-and-agents.md` ("Selecting text in Claude
    Code's or OpenCode's tab"), `docs/user/keyboard-and-mouse.md`.

- **Desktop packages: install halugraph on Windows, Linux and macOS** (asked for: "a Windows desktop installer that
  checks the dependencies … and makes a desktop shortcut", "a Linux / macOS install script as a one-liner", "i want
  the packages to be small and it is fine if they have dependencies, offer links to their installer don't install
  them", "in halugraph, offer first the downloads, then a separator/OR line, then the login", "add a desktop icon /
  application entry for linux and as appropriate for mac, and show a 'select folder' dialog in all platforms if open
  w/o a folder path"; owner answers: served by halugraph.com, unsigned for now, automatic updates, an uninstall, the
  owner signs each release, MIT). Spec §14.
  - **Packages** (about 2–3.7 MB; Node, git, Python and the agents are checked and linked, never installed):
    **Windows** `setup.exe` (NSIS, per user, no admin: `%LOCALAPPDATA%\Programs\halugraph`, Start menu + desktop
    shortcuts, the user PATH, an Apps & features entry) with `halugraph.exe`, a small C launcher built with zig 0.17.0
    (no console window; the folder picker, dialogs, PATH editing, the dependency check, `install.json` edits);
    **Linux / macOS** `curl -fsSL https://halugraph.com/install.sh | sh` (`~/.local/share/halugraph` or
    `~/Library/Application Support/halugraph`, a `.desktop` entry + icons + a desktop icon, or
    `~/Applications/halugraph.app`; macOS marked "preview — not yet tested on a Mac"). Each release sits side by side
    in `versions/<R>/` behind a `current` pointer.
  - **Opening without a path:** the icon and `halugraph` outside a project show a native folder picker (halugraph.exe
    / PowerShell, `osascript`, zenity / kdialog), else a one-time-token start page in the browser. Home, drive roots,
    Desktop / Documents / Downloads, the install folder and `~/.halugraph` are refused; an empty folder becomes a
    project; any other folder is asked about first (what git will commit). `halugraph` inside a project starts it as
    before; `halugraph stop` stops the current folder's project. Servers started from the icon stop after 30 idle
    minutes; File → Stop halugraph.
  - **Updates:** checked at most daily, installed side by side, only from a manifest signed with the owner's ed25519
    key (`npm run sign-release`, a passphrase at a terminal — agents never sign) and with a higher `seq` (no
    downgrade or replay); `halugraph update [--on|--off]`, `HALUGRAPH_NO_UPDATE`. §14.11 says exactly what this
    protects (not the first download; the repository is private, so no out-of-band check exists yet).
  - **Uninstall** (Apps & features, `halugraph uninstall`): an allow list of what the installer made, never a project
    (a folder holding `.hlg` is kept and named), never through a link or junction.
  - **halugraph.com:** "Run halugraph on your computer" first (Windows, macOS preview, Linux, with what each needs and
    an honest unsigned-installer note), then "or", then the sign-in; the same on the password sign-in page;
    `/_/download` lists every file with its checksum. The gateway serves `dist/downloads/` from memory under hashed
    `/_/dl/` URLs; `release.sh` refuses a release whose downloads are unsigned or wrong (`--no-downloads` to opt out);
    doctor has a `downloads` row. Without packages the pages are as before.
  - **The editor:** a Welcome card lists missing dependencies with their links (`GET /api/dependencies`,
    `halugraph check`), an installed copy shows its release and update state.
  - **Build:** `npm run package` (zig + makensis on the build machine, nothing downloaded; budgets enforced; byte-
    reproducible archives), `npm run sign-release`, `npm run wip -- --test-key` for test-channel packages; `LICENSE`
    (MIT) and `THIRD_PARTY_NOTICES.txt` in every package.
  - Built on a machine without Windows: node-pty's bundled ConPTY stays (the Windows archive is at about 98 % of its
    3.8 MB budget), the real-Windows suites skip with that reason, and the owner's manual Windows check of the wip
    build is the real test. Designed with a critique round; contracts first with a review; eight builders in
    parallel; an integrator; a security and a correctness / UX review (24 findings, 23 fixed); a fixer; a verifier
    (74 mutations, 70 caught at first — the four gaps closed after) who also fixed a wrong NSIS retry; e2e
    `install-sh.spec.ts` (dash and busybox), `desktop-start.spec.ts`, `cloud-downloads.spec.ts`.

- **Project .zip: download a backup, start a new project from a .zip (cloud only)** (asked for: "an option to backup
  the repo as a zip the user can download, and also upload to work without git", "the upload only on new project",
  "don't have this feature in non cloud builds"). **Download .zip…** sits in the dashboard's project ⋮ menu and in a
  hosted editor's File menu (unsaved edits are saved first): a dialog shows the size, with or without the git
  history, and what is left out (nested repositories, special files, unsafe names); the download is a single-use
  60 s link bound to the session, streamed (2 GB / 200 000 entries at most, a 10 GB per-user daily budget charged as
  bytes are sent, 2 streams per user and 6 in all, cut below 32 MiB per 10 minutes or after 6 h), named
  `<project>-<yyyymmdd>-<hhmm>.zip` with one top folder. What reaches your computer runs nothing there: the `.git`
  part is an allowlist (no hooks, a rewritten config without credentials, an index that git can read and that names
  no path inside `.git`), working-tree paths with a `.git` segment or alias are left out, and ignored files are never
  included. **New project → Start from → Upload a .zip** (up to 95 MiB) unpacks into a new project — with its history
  when the `.zip` has one, imported with git never running on the uploaded `.git` (index-pack with fsck under an
  address-space cap, refs checked, only HEAD's tree written, links that leave the project refused), else one
  "Imported from upload" commit. The reader treats every `.zip` as hostile (overlapping entries, lying sizes, bombs,
  traversal, `.git` aliases, links, encrypted entries, zip64 tricks: 99 fixtures and a seeded fuzz test); ignored
  files and `node_modules` are not unpacked. A project whose agent files (AGENTS.md, CLAUDE.md, `.claude/`,
  `.codex/`, `.agents/`, `.mcp.json`, `opencode.json`, `process/`, `tools/`) differ from halugraph's own gets a warning at upload
  and a note in the hosted launcher until you hide it ("matching files do not make a .zip safe"). The gateway never
  parses a `.zip`; downloads and uploads are audited and rate-limited; config `limits.max_zip_upload_mb` and
  `limits.download_gb_per_day`. The dashboard and the landing page now say: "halugraph.com keeps no backups — Push or
  Download .zip is your backup." Local mode is unchanged (no route, no menu item, no text; `cli.mjs` holds no cloud
  code — a build test checks its inputs); the hosted page loads the dialog as a separate chunk. No new dependency
  (an own zip writer / reader in `src/cloud/zip/`). Spec §13.15. Designed (revision 4, after a critique that moved
  hooks and config out of downloads), five builders, an integrator, a security and a spec / UI reviewer (9 findings,
  among them a crafted index that recreated runnable hooks in the unpacked copy), a fixer, a verifier who found and
  closed a hole in that fix, a second security review of the final code (one low-severity gap — an index entry
  below a link — closed), and a last round for six loose ends (refusal reasons, "and N more warnings.", a quadratic
  check, UTF-8 split across chunks); e2e `cloud-zip.spec.ts`, integration `zip.test.ts`.
- **OpenCode support** (asked for: "can you add opencode support?"). OpenCode (1.x; checked with 1.18.34) is the
  third agent next to Claude Code and Codex: the launcher's order is Claude Code, Codex, OpenCode, Manual (the first
  ready one is preselected, so nothing changes for anyone who has Claude Code or Codex). New projects get
  `opencode.json`: halugraph's MCP server through the same frozen relay (a 600 s tool timeout, so `wait_for_event`
  blocks 540 s; 50 s without a reported limit), `"shell": "bash"` (Git Bash on Windows; halugraph's terminals set
  `OPENCODE_GIT_BASH_PATH`), and permissions measured against the real binary: the commands and edits
  `.claude/settings.json` allows plus a short list of everyday ones, ask for every other command and edit, deny the
  compile snapshots, `compile.json` and `assets/`; per-agent blocks keep OpenCode's subagents off the loop
  (`explore` reads only; `general` gets no halugraph tool and no client command; `plan` keeps its no-edit rule).
  Detection: `0.x` (the archived Go `opencode`) and npm placeholders are "outdated"; versions below the checked
  ones start with a hint; preview builds count as current. The first prompt is withheld until a model is set up
  (an auth file, a configured model / provider, or one of 13 provider key variables — never a wildcard); the
  launcher, Manual and connect cards say how (`/connect`). MCP: clientInfo `opencode` gets its own wait cap; the
  prompts are `/halugraph:compile` and `/halugraph:review`; `hello --name OpenCode`. Compile fan-out: OpenCode's
  subagents run in the foreground, which the compile text now says. `.gitignore` ignores `.opencode/plans/`;
  AGENTS.md stays under its budget (19,700, one constant in `templates/agentsMdBudget.ts`). Cloud: the workspace
  image installs OpenCode at a pinned version (`OPENCODE_VERSION`, which must be one of the checked versions) with
  `OPENCODE_DISABLE_AUTOUPDATE`, and the release smoke runs `opencode --version`. Tests: a fake `opencode` CLI for
  the launcher and the TUI e2e, the permission rules checked with a copy of OpenCode's matcher
  (`templates/opencodeRules.ts`) against its config schema, an opt-in run of the real binary against a fake model
  (`HALUGRAPH_TEST_OPENCODE`). Researched by running the real 1.18.34 against a stub MCP server and a fake
  model, a spec with a critique round, builders in parallel, a reviewer (5 findings, all fixed: the key-variable
  wildcard, preview builds, model warnings on the Manual / connect cards, the foreground-subagent clause, docs
  that called the extras read-only), and a verifier (13 mutation checks; the full suite, the python client tests,
  e2e and cloud e2e). Not yet run: the real OpenCode on Windows.
- **"Agent says", and graphs that follow changes on disk** (asked for: "'agent asks' should also have an option to
  say 'agent says' for agent modals, and the graphs should be reloaded if the file on disk changes"). Dialogs get
  `kind: ask | say` (client `ask` / `dialog --say`, the MCP tools, `POST /api/dialogs`): a "say" dialog shows
  **Agent says** — a statement to read and acknowledge; without a kind, a dialog with one action and no text field
  is a "say" (so old projects' clients get it right), anything else an "ask". The agent is told when to use which
  (say / notify / ask). On disk changes: every writer already reloaded clean graphs; what failed was a graph with
  unsaved edits — a quiet "changed on disk" conflict, because **messaging the agent never saved first**. Every
  message to the agent now saves unsaved edits first (one commit, as Compile does), so the agent reads what you see
  and its edit reloads; real edits made while it works still get the conflict (Keep mine / Reload). Also fixed: a
  graph deleted and written back a moment later no longer closes its tab (a 1.5 s grace; otherwise the tab stays as
  "Graph not found" until the file returns), and an outside revert to the version the UI just saved is no longer
  mistaken for the server's own write. e2e `external-changes.spec.ts` (every writer, both watcher modes, real
  Windows). Investigated by reproduction first; two builders, a reviewer (2 findings), a fixer and a verifier.
- **Workspaces: blocked host names and bandwidth caps** (asked for: "block fg.nilware.io and tkd.nilware.io. limit
  each workspace to 100 mbps downlink and 50 mbps uplink (the line is 1000 mbps / 500 mbps)"). `firewall.
  extra_blocked_hosts`: wsd resolves each name at start and every 60 s (the host's resolver and each `docker.dns`
  server, CNAMEs followed, at most 8 IPv4 addresses per name) and drops them in its own chain `HLG-HOSTS`, jumped to
  first in `HLG-FWD` — so established connections to a newly blocked address are cut too. Fail closed: a failed
  lookup keeps the last addresses (persisted across restarts), "no record" holds them 24 h, an address stays 10 min
  after it was last seen; private ranges, the pool and the DNS servers are never blocked. `limits.net_down_mbit` /
  `net_up_mbit` (ACL overrides up to `limits_max` 1000 / 500; unset = no cap) are enforced with `tc` on each
  workspace's bridge `hlg<n>`: HTB + fq_codel at the cap downlink, the same on an IFB device `hlgup<n>` for the
  uplink, traffic between the host and the workspace (the editor, previews, sites, downloads) in an unlimited
  class; installed with the bridge, checked every 60 s (one retry, then the workspace is stopped — never uncapped),
  removed with it. doctor: names and their addresses, the drops, the qdiscs per running workspace, a kernel-module
  preflight, and a probe that installs the caps on its own bridge. ornio's example: fg.nilware.io, tkd.nilware.io,
  100 down; no uplink cap on ornio, whose Tegra kernel has no IFB (the owner first chose 20 Mbit/s up, 2026-10-03). One builder, a reviewer (13 findings), a fixer and a verifier (a startup race fixed; 74 mutation runs);
  `net.real.test.ts` gains opt-in root tests (a real resolver, real blocks, a measured 20 / 10 cap).
- **Publish to halugraph.cc** (asked for: "a publish button for the cloud implementation. it publishes the final
  build to halugraph.cc", "<login>.halugraph.cc/project and the user should be able to select a project as their
  default (login.halugraph.cc)", and "make publish: true for all users for now"). The project page's **Publish**
  button (and File → Publish…) copies a snapshot of the build it shows out of the workspace — a framed archive the
  gateway receives as hostile input (sizes, names, links, aborts, time limits; a build holding the user's private
  preview address is refused) — into `data_dir/sites/`, and switches it in atomically. Sites are served by the
  gateway at `https://<login>.halugraph.cc/<project>/` and the chosen default at `https://<login>.halugraph.cc/`
  (slug paths win; an index without a default): GET/HEAD static files, content-addressed ETags, Range, `nosniff`,
  CORP, no cookies (`Clear-Site-Data` on HTML), no inherited `noindex`, at most 128 answers (16 per client, 32 per
  network) and per-IP / per-network byte budgets. Logins must be DNS labels (a reserved list); renames follow ids.
  The dashboard shows each site with copy / open / default / unpublish; admins list, unpublish (30-day quarantine),
  block and unblock; `halugraph-cloud sites list|unpublish|block|unblock|rebuild-index`. Config: `publish_domain`
  and `publishing` (`access: acl` by default — ornio: `everyone`, the owner's decision — `max_sites`,
  `max_site_mb`, `max_site_files`); the ACL key `publish`. `HostedInfo.publishUrl` is now set (the App node's
  link previews use it); a compiled app names its saved data `<project>/<graph>`, since a user's sites share one
  origin. Deployment: two vhosts (`halugraph-publish.conf`, `halugraph-publish-cf-ranges.conf`), doctor checks,
  runbook steps, a rollback that refuses until `publish:` keys are removed. New dependency `mime-types` (already in
  the tree through express; the same content-type table as the preview). Spec §13.13. Contracts first, five
  builders, an integrator, two reviewers (13 findings, all fixed: an overlong compile id poisoning the index, one
  client holding every answer slot, IPv6 budgets per /64 only, rebuild-index resurrecting taken-down sites, …), a
  verifier with 30 mutation checks; e2e `cloud-publish.spec.ts`. This commit also repairs spec text that the
  earlier commits ea9cb84, 4a5c580 and 4511f3c placed wrongly when they were staged from shared files.
- **Compile guidelines: subagent fan-out, and fast browser tests** (asked for: "ask the user for fan out to
  subagents if the graph is big", "also if the graph is dense but the work is complex enough and can be broken
  down", and "use lower resolution proxies and be mindful of rendering speed during tests"). After the plan, the
  agent judges the work (about 15+ new or changed modules, or 3+ new or changed heavy nodes — shaders, 3D, audio
  engines, state machines; a one-label recompile is small), proposes a split (subgraphs first, then groups of heavy
  nodes; coupled nodes stay together; the ports between pieces written into plan.md first) and asks the artist
  with `ask` / `ask_user` (100 s; no answer = one by one; the answer remembered in agents/memory.md; Codex never
  asks). Subagents get their module files, the plan, the node specs and the module conventions, write only their
  files, never run npm or the build or touch halugraph, are told they skip AGENTS.md's startup and wait loop, and
  run in the background so the lead keeps posting updates and sees a cancel. Tests: heavy visual nodes get a cheap
  mode under `?hlg-quality=low` (about half resolution, fewer particles, simpler post-processing, capped frame
  rate; never in the shipped app or the App picture); browser tests at 640×360, device scale 1, waiting for frames
  or state, Chromium by default, always closing the browser. In compile.md (Steps 4, 7, 11, §7), the vite-app
  README, a one-line AGENTS.md pointer (19,488 of 19,500 bytes) and the compile text in both dialects (hosted:
  a "Test light" line), so existing projects get both. One builder, a reviewer (12 findings, 11 fixed), a
  verifier with 27 mutation checks.
- **A taller bottom panel, and optional auto-collapse** (asked for: "by default make the bottom panel a bit taller so
  the terminal view is better visible, and add an auto collapse feature that can be turned on"). A fresh or reset
  layout gives the bottom group 35% of the workbench (320–420 px, at most 45%; was 220 px): a terminal shows 15–16
  rows instead of 9 at 1280×800 / 1600×1000; saved layouts are untouched. **View → Auto-collapse bottom panel**
  (off by default, per browser: `halugraph.bottomPanel.autoCollapse.v1`) folds the group to its tab strip when you
  work elsewhere (a click or focus in the editor, canvas or side bars) and opens it again at its last height on a
  tab or strip click, Ctrl+`, Ctrl+Shift+M / Y, any "show panel" command or focus moving in; never while focus is
  inside it, during a drag or a resize. Contents keep their expanded size while folded, so a terminal is never
  resized to the strip. 140 ms, none with reduced motion; `aria-expanded` on the tabs. The journey e2e helpers
  zoom out a step when the shorter canvas has no room. Built test-first; a verifier fixed two real bugs (a
  collapse mid-drag; a collapsed terminal fitted to one row) and ran 96 unit and 7 e2e mutations.
  **The pin** (asked for: "an icon on the far right of the panel like the pin icons on visual studio"): a pushpin at
  the far right of the bottom tab strip toggles the same setting — pinned (upright) = stays open, unpinned (on its
  side, accent) = auto-hide; `aria-pressed`, a stable name, the two tooltips, a focus ring; a click only toggles
  (the View check mark follows), a mouse press keeps a terminal focused, and on a collapsed strip it pins the panel
  open again.
- **Compile status updates in the Agent tab** (asked for: "instruct the agent to give periodic status updates as it
  goes through the compilation process to the agent tab"). No new command: an update is a plain `log` line that
  the server ties to the compile the agent works on (`LogEntry.compileId`, set by the server only — from the
  `wait` that handed over the compile, or a successful `compile start` / `progress` / `done`, until `compile
  done`, a cancel or the next `wait`), so every client version and the MCP `log` tool work unchanged; the server's
  own lines about a compile carry it too. The Agent tab shows each compile as a **card** (graph, state, live
  duration, progress, the latest 3 updates while running; the outcome, a failure's reason and "Show all N
  updates" after; preparing shows "Preparing — copying the app of …"), and a quiet announcer reads at most one
  update per 30 s. The instructions (compile.md "Updates for the artist", AGENTS.md, both dialects of the compile
  and hello texts and the MCP server instructions — so existing projects get it): one plain line as each step
  begins (what was finished, what starts now), and in long steps about every 5 modules or 10 tool calls, never
  per file, never repeated in fix attempts. Spec §5.4, §5.6, §6.1, §6.2, §6.4, §6.5, §7.5. Designed and
  critiqued, two builders, two reviewers (8 findings: 7 fixed — the preparing text, a stale update read after a
  reload, steps announcing work after doing it, …; 1 kept as the spec says: a message sent mid-compile stays above
  the card), a verifier with 16 mutation checks; real Windows: 1514 unit tests, the e2e and the python client.
- **halugraph.com: a public landing page, search engines and link previews, with an editor screenshot that stays
  in sync** (asked for: "do the same for halugraph.com, with a screenshot of the editor which is refreshed as the
  project evolves"). Signed out, `/` is a server-rendered page without JavaScript (nothing can flicker): the
  approved texts, one sign-in link, the editor picture (2× via `srcset`), how it works, the workspace, the
  operator notice. Landing and sign-in pages carry description, canonical, Open Graph, Twitter card, JSON-LD and
  icons (`/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, generated from the mark by
  `scripts/site-icons.mjs`); every other answer of the public host gets `X-Robots-Tag: noindex, nofollow` by
  default; `/robots.txt` and `/sitemap.xml` (evaluated by doctor per RFC 9309, Cloudflare's managed robots.txt is
  the owner's choice); preview hosts answer a public `Disallow: /` + `Disallow: /*` (beats Cloudflare's managed
  `Allow: /`) before the preview-access check. The picture: every release runs `deploy/workspace/og-shot.mjs` in
  the new image (offline, unprivileged, no writable mount — the PNG comes back on stdout, capped) on
  `examples/sketch-to-app`, 1200 × 630 and 2×; served at `/_/og/editor-<sha256/16>.png` (immutable, other hashes
  302); a failed shot keeps the previous release's picture with a warning and never stops a release
  (`release.sh --og <name>` retakes it). doctor: `og-file`, `e2e-public`, `e2e-og`, `e2e-preview`. Spec §13.14
  (+ §13.13 placeholder), §13.2/6/7/9/11/12. Contract module first, two builders + docs, two reviewers (8
  findings, all fixed: Cloudflare's managed robots.txt opening previews, the harness dropping `--og-dir`, a 9 vs 5
  min estimate, …), a verifier with mutation checks; e2e `og-shot.spec.ts` (also on real Windows) and every
  cloud spec.
- **Previews open only for their owner** (asked for: "preview urls should only work for the user developing them
  … if they are already signed in in halugraph.com it shouldn't re-ask for a password"). A preview request
  without the preview host's access cookie is answered the same way for every well-formed id, before any lookup:
  a navigation goes to `https://<public>/_/preview-handoff`, which checks the halugraph.com session and that its
  user owns the project — anyone else, admins included, gets the unknown-preview 404 — and sends the browser
  back to `/_/preview-auth` with a single-use, 60 s token (signed with a key derived from the session key, bound
  to the preview id, the user, the session and the browser's own state cookie). The callback sets
  `__Host-halugraph-preview` (`Secure; HttpOnly; SameSite=None; Partitioned`, 12 h, never past the session,
  renewed silently) and redirects to a checked same-host path. Everything else without access gets 401 (fetch
  metadata decides). Sign-out, Sign out everywhere and an admin's End sessions end access at the next request;
  `users revoke` within 5 s, a password change within 15 s, rotation at once. Per request: at most one HMAC per
  distinct cookie value, a `stat`, one session read per 60 s. No loops (a 30 s marker), a self-retiring service
  worker, `private, no-store`, CORP `same-origin`. The Preview panel's frame completes the hand-off itself on
  ornio's same-site setup; with a separate preview domain it falls back to `POST /_/api/preview-handoff`.
  Agents cannot pass the hand-off: hosted project servers publish `hosted.localPreviewBaseUrl`
  (`http://127.0.0.1:<previewPort>/preview/`), `/preview*` redirects there, and the hosted agent texts (both
  dialects) name it. The dashboard says "Only you can open this link". Spec §13.7 "Preview access", §13.1–§13.3,
  §13.6, §13.9–§13.11, A.5. Contracts and a cookie spike first (variant A on `*.localhost`), four builders, two
  reviewers (7 findings, all fixed: service-worker paths under `/_`, docs, a dead-end 401 hint for old-image
  agents …), a verifier with mutation checks; vitest 11486 passed, python 335, e2e 77 (all cloud specs, local
  preview / MCP specs). Rolling back the release reopens previews to anyone with the link.
- **Playwright is easy to find in a workspace** (an agent on halugraph.com looked for `chromium` on the PATH and in
  `~/.cache/ms-playwright`, found nothing and concluded there was no browser). The image puts `chromium`
  (with `--no-sandbox`: the container is the sandbox and has no user namespaces) and `firefox` on the PATH, small
  wrappers around Playwright's own browsers resolved at build time — the build fails if one is missing or not
  exec'd; `release.sh`'s smoke container checks both answer `--version`. New projects' AGENTS.md §8 says where to
  look first (`command -v playwright chromium`, `$PLAYWRIGHT_BROWSERS_PATH`) and never to install browsers; the
  template allows `Bash(command -v *)`. Nothing links `~/.cache/ms-playwright` (another Playwright version must
  still download its own). A verifier found and fixed a build check that could never fail (a loop body
  ignoring `set -e`); 26 mutation checks. Existing projects learn it too: a hosted project server whose image sets
  `HALUGRAPH_PLAYWRIGHT_VERSION` publishes `hosted.playwrightVersion`, and the hello text (one line) and compile
  step 9 say Playwright and its browsers are installed and never to install others — both dialects; local mode and
  hosted without the variable unchanged byte for byte (pinned by digest).
- **New project from a template** (cloud; asked for: "choose from a template, and add haluworld, which git
  clones in a repo without origin"). cloud.yaml `project_templates` (≤ 20 `{id, title, description, repo,
  branch?}`, `repo` https only — http only on loopback in dev; a `<…>` placeholder is refused) feeds the
  dashboard's **New project → Template** (Empty project first and default; progress in the dialog, **Hide** hands
  it to the Projects card). The workspace clones it (`POST /control/projects/template`; an older supervisor →
  `outdated`) with job-style git settings — no hooks, no credentials or prompts, https only, no submodules or
  bundle URIs, `fetch.fsckObjects` + `fsck --strict`, the import's symlink / path checks (`verifyAndCheckout`),
  5 min, 512 MiB fetched, 200 000 objects, 50 000 files and folders, 1 GiB of contents and a watched checkout
  (1.5 GiB: `.gitattributes` filters cannot blow it up) — into a staging folder renamed into place; `.hlg` must
  parse; `origin` is removed; `.hlg`'s name / description follow the dialog in one commit. Failures leave
  nothing behind; a name being cloned is taken at once (409). The ornio example ships **haluworld**
  (`https://github.com/halugraph/haluworld.git`); `halugraph-cloud dev` serves a local sample. Spec §13.1, §13.8,
  §13.9, §13.10, §13.11, A.5. Designed, built by two builders, reviewed (8 findings, all fixed: shared subtrees
  past the entry limit, `.gitattributes` expansion, a queued rename into a cloning name, …) and verified with
  mutation checks; e2e `cloud-template.spec.ts`.
- **The App node writes link previews and search-engine content** (asked for: "social media previews … using
  the to-publish url", then "optimize it for SEO … without a flicker on first load"). New inputs `url` and
  `description`; the compiled `index.html` gets the description, canonical link, Open Graph (`property=`) and
  Twitter card (`name=`) tags, JSON-LD (`WebApplication`), `icon.svg`, and — where a browser is available —
  `og-image.png` (1200 × 630) and `apple-touch-icon.png`, taken by the new project tool
  `tools/cmd/halugraph-picture.mjs` (`app` / `icon` / `remove`: serves the build on 127.0.0.1 port 0, runs
  `playwright screenshot`, refuses blank pictures, always stops; `node …`, so Claude Code never asks — no
  browser: no picture, `twitter:card` = `summary`). The address: the `url` input, else the action, else
  `hosted.publishUrl` (new optional `HostedInfo` field, set once Publish is available), else relative URLs and a
  one-time info problem. No flicker: the vite-app template's first script sets `hlg-js` on `<html>` before the
  first paint, and the static `<header class="hlg-seo">` (the page's one `<h1>` and description) sits outside
  `#app`, visually hidden by the stylesheet from the first frame — nothing is shown and then removed. Seeded
  apps add the script and rule when missing. New projects only (the upgrade is described in
  compiling-and-preview.md). Spec §2, §3.4. A review (14 findings: a permission-prompt stall, a fixed port,
  step order, …) was fixed by one agent and verified by another with 57 mutation checks; real Windows ran the
  helper and App node tests (64 passed, including the screenshot through `playwright.cmd`).
- **Preview on / off** (asked for so an app opened in another window does not run twice): an eye button in the
  Preview toolbar ("Run the app in the Preview", `aria-pressed`), **Run → Turn preview off / on** and the
  placeholder's **Turn on**. Off unmounts the frame — nothing of the app runs there; new builds load nothing
  until it is on again; **Open in a new tab** still works. Remembered in `halugraph.preview.enabled` (per
  project in the cloud). Showing a build from Compiles or Welcome, and the tutorial's "Watch it build" step,
  turn it on; a Compiles row no longer claims its build is shown while the Preview is off. Spec §7.1, §7.5,
  §7.7, §13.6. One builder, two reviewers (15 findings: 12 fixed, 1 kept as designed — the choice is shared
  by the windows of a browser, documented), a separate verifier with 11 mutation checks; e2e
  `preview-toggle.spec.ts`.

### The first deployment on ornio, and Playwright in the workspace

halugraph.com runs on ornio behind Cloudflare with password sign-in (`deploy/ornio/README.md`). What the
deployment changed, and what was asked for after it:

- **Playwright in every workspace** (asked for so that sites can be tested): the workspace image installs
  `@playwright/test` at the new pin `PLAYWRIGHT_VERSION` (1.63.0) with Chromium, Firefox and WebKit and their
  system libraries in `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`: read-only, shared by every workspace, none
  of it in a user's volume). `HALUGRAPH_PLAYWRIGHT_VERSION` names the version, so a project installs
  `@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION` and finds the browsers. `release.sh`'s smoke container runs
  `deploy/workspace/playwright-check.cjs` (each browser opens a page, offline, unprivileged) and releases no image
  whose browsers do not start. docs/user/cloud.md "Testing sites with Playwright" says how to use it.
- **Built apps were blank pages in hosted previews** (reported by an agent in a workspace): the browser sends
  `Origin` with every `<script type="module">` and `crossorigin` stylesheet — what Vite emits — and the project
  server's preview listener refused the public preview origin (`https://<id>.halugraph.com`) with 403 JSON. In
  hosted mode the preview listener now admits the origin of `hosted.previewBaseUrl` (spec §5.3, §13.1); the API,
  the WebSockets and MCP still refuse it. The preview host also drops an `Origin` that is the page's own
  (`isOwnPreviewOrigin`, spec §13.7), so a link rotated while the project server runs, or a trailing-dot host,
  loads too; any other origin is still refused. Tested on the hosted server, in the gateway policy and through
  the gateway (`isolation.test.ts`), each mutation-checked; an independent review found no security regression.
- **"New project" failed in every workspace** ("cannot find templates/project above /opt/halugraph/dist/server"):
  the image now carries `templates/project/`, and the smoke container creates a project before a release.
- **A demo without Authenticated Origin Pulls**: `deploy/ornio/apache/halugraph-cf-ranges.conf` admits
  Cloudflare's published address ranges only, with previews on `*.halugraph.com` in the same vhost; `doctor`
  recognises Apache's 403 as that origin check.
- **Start order**: wsd's unit waits for its socket (`ExecStartPost`), so the gateway no longer logs "wsd not
  reachable" at boot. The pins in `deploy/workspace/versions.env` are filled in (Ubuntu 24.04 digest, Node
  22.23.3, Claude Code 2.1.287, Codex 0.160.0).

### M7 addendum — Password sign-in for demos

Cloud mode can now sign people in with **passwords** instead of the GitHub App (`auth: password` in
cloud.yaml), so a demo needs no GitHub App, no client secret and no App key. Requested because creating the
App is a hurdle for now; GitHub sign-in stays the default. Four builders, two adversarial reviewers (1 high —
Push in password mode was broken by the supervisor dropping the push mode —, 5 medium, 10 low), and three fix
rounds, each followed by a separate verifier, built it test-first. Spec §13.3 "Password sign-in" describes it.
Test status at the end (Linux): typecheck clean; vitest 10974 passed, 58 skipped; python 335; build ok
(`cloud.mjs` 3006 KB); Playwright 288 passed (new: `e2e/cloud/cloud-password.spec.ts`). Real Windows, the
touched local-mode and pure code (git routes, static guard, tree links, passwords, config): 409 passed, 7 skipped
after one test expectation was corrected (a remote path is reported as git stores it, as in local mode).

- **The ACL is the password file**: entries with `login` + an scrypt `password` hash (and the usual role and
  limits). `sudo halugraph-cloud acl passwd <login> [--role admin]` adds a user or sets a password (asked twice
  without echo; the file keeps its comments, owner and 0640); `acl hash` prints a hash. The file must not be
  readable by others; entries of the GitHub kind make it invalid.
- **Signing in**: `/_/signin` (the dashboard's sign-in screen) posts JSON to `POST /_/auth/password`; an
  unknown login and a wrong password get the same 401 after the same work. Limits per address and network,
  10 failures per login per network and 100 per login in 10 min, 20 successful sign-ins per login, at most 2
  password checks at a time (32 waiting); the gateway raises libuv's pool to 8. Changing a password signs the
  user out everywhere; a `users revoke` stands until that user's own entry changes.
- **Without GitHub**: Push runs inside the workspace with the user's own credentials (a token or an SSH key set
  up once in a terminal; the hint says how); "New project from GitHub" and push targets are hidden (clone in a
  terminal instead); the GitHub-only API answers 409 `not-available`. Password users get ids from 2^50 + n and
  a `<login>@<public host>` git e-mail.
- **Deployment**: systemd drop-ins (`deploy/ornio/auth-password/`) let the units start without the GitHub
  credentials; the runbook has a demo path; `doctor` skips the GitHub checks and warns that password sign-in is
  meant for demos. `halugraph-cloud dev --auth password` (alice / alice-demo, bob / bob-demo) tries it locally.

### M7 — Cloud mode (and Push)

halugraph can now run as **one service for many artists** — `halugraph.com` on ornio behind Cloudflare — and
every project, local or in the cloud, gets a **Push** button. Artists sign in with GitHub (an ACL file,
re-read at every login attempt, says who may), get their own isolated workspace with a 50 GiB disk, and use
the same web UI as locally at `halugraph.com/<login>/<project>/`. The first design was reviewed by three
agents (security, ornio operability, scope) before any code; their findings — a socket that a workspace could
swap for a link to Docker's socket, a root-equivalent internet-facing process, a GitHub token inside the
workspace — reshaped it into spec §13 as built. Eight builders, four cross-area fixers, two e2e writers, six
adversarial reviewers (6 high, 15 medium, 38 low findings; no critical), seven fixers and three fix
verifiers built and checked it, test-first. **Nothing has run on ornio yet**: Docker, loop images, iptables and
the real GitHub are exercised only by the opt-in suites, which run there with the owner's approval (spec
§13.11, `deploy/ornio/README.md`). Test status at the end of M7:

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | — |
| vitest (node + ui) | 10658 passed, 57 skipped (369 files + 4 skipped) | 9881 passed, 824 skipped (Linux-only cloud suites), 9 failed in the full run — Linux-only cloud tests without their platform skip (POSIX modes, process groups, a POSIX path, Windows' own child environment); fixed, and those 4 files re-run: 34 passed, 16 skipped |
| python client tests | 335 run, 15 skipped (the client did not change) | not run (unchanged) |
| build | ok — `cli.mjs` 2169 KB, `cloud.mjs` 2924 KB, `dist/dashboard`, 7 of 7 PTY packages | not run (the Linux-built bundle runs there) |
| Playwright (45 spec files; new: `e2e/local-push.spec.ts` and 6 in `e2e/cloud/`) | 284 passed (6 workers, 4.7 min) | not run |
| opt-in real suites on ornio (Docker, loop images, network) | not run: they need ornio and the owner's approval | — |

Review loop: the six reviewers' 59 findings were fixed by owner, then a fix verification, then three more
small rounds (each fix verified by a separate agent) until no finding above low was left; the last
verification found only low ones, fixed in round 6. Several CPU budgets of the new performance tests were too
tight for a full parallel run (up to 2.5× the time measured alone) and now have about 4× headroom; the one
mutation such a budget had to catch (the per-8-byte charge of an ASCII fold) is pinned by a step-count test. Local-mode changes were checked on real Windows in
targeted runs (push / pull routes, the static guard, asset types, the UI).

**Security model (spec §13, "Security stance")**
- Every workspace is hostile. Nothing privileged opens, walks or `connect()`s a path inside a user's volume;
  no secret that is not the user's own enters a workspace; the internet-facing gateway has no host
  privileges; every resource is bounded by the kernel.
- **The gateway** (`halugraph-cloud gateway`, user `halugraph`, not in the docker group) does login, ACL,
  sessions, the dashboard, routing, a strict request / response policy and the UI's own files.
- **wsd** (`halugraph-cloud wsd`, root, no network listener) is the only privileged part: the Docker Engine
  API, one preallocated ext4 image per user, the firewall, the GitHub App key and push / pull / import jobs —
  a fixed verb set on `wsd.sock`, host-only verbs (`retire`, `grow`, `volume …`) on a root-only `admin.sock`.
- **A workspace** is one container per user: its own host uid (never the operator's), its own bridge network
  and firewall chain (no host, no LAN, no other workspace, no SMTP), read-only root, no capabilities, explicit
  `runc`, cgroup limits under one slice; the supervisor inside answers only with a per-start key.
- **Push without a token in the workspace**: one GitHub App does login and push; a job container gets a git
  bundle and a one-repository installation token (write for a push, read for pull / import) on stdin, checks
  every object with fsck, and never sees the user's config or hooks.
- **Previews** live on a separate domain, one origin per project, as capability links; a preview request
  never starts anything; files are served only when their real path is inside the build folder.

**New: cloud mode (`src/cloud/`, `src/dashboard/`, `deploy/`)**
- `bin/halugraph-cloud.js` (`gateway`, `wsd`, `workspace`, `project-server`, `job`, `doctor`, `acl check`,
  `users`, `workspaces`, `volume`, `audit verify`, `dev`); `dist/server/cloud.mjs` is bundled by `npm run build`.
- Identity keyed by numeric GitHub id (renamed and reclaimed logins cannot inherit a workspace); GitHub App
  login with PKCE; hashed sessions; standing revocation markers; an HMAC-chained audit log with a signed head;
  rate limits keyed by IPv6 /64.
- The gateway: a hand-rolled HTTP / WebSocket proxy (streaming, limits, 95 s → 504, pings), header allowlists
  both ways, a sandboxing CSP for everything a workspace sends, the UI page under a strict CSP with
  hashed inline scripts, preview hosts, admission (running workspaces, committed memory, MemAvailable, disk),
  idle stop (30 min without activity, 8 h without the user), usage from statfs with the 80 / 95 / 98 % levels,
  operations for long actions (Cloudflare's 100 s limit).
- The dashboard (`/<login>/`) and the admin page (`/_/admin/`, metadata only — admins never open a user's
  project): projects, import from GitHub, push targets, preview links, usage, sessions.
- `halugraph-cloud dev`: the whole thing on one machine with a fake GitHub (alice = admin, bob) — no Docker,
  no root.
- `deploy/`: the workspace image (pins in `versions.env`, filled in on the host), systemd units, the Apache
  vhost with Authenticated Origin Pulls, `release.sh` (candidate image, smoke test, then the release tag), and
  the operator runbook with every root step listed for approval.

**Changed in local mode**
- **Push** (toolbar, File menu, `git.push` / `git.pull`): to the branch's upstream with the user's own git
  credentials; asks for a remote when there is none; a rejected push offers Pull and merge or Push as a new
  branch; never forces; `↑N` in the status bar; the History panel marks the last pushed commit. Routes
  `GET/POST /api/git/remote`, `POST /api/git/push`, `POST /api/git/pull`, `GET /api/git/operations/<id>`.
- `GET /api/activity`; `TerminalInfo.lastIoAt`; 507 with "the disk is full" for any write that hits ENOSPC;
  a declared JavaScript / wasm type is never stored or served as such; the preview listener follows a link
  only inside its build folder, on every platform.
- The UI works under a base path, scopes its browser storage per user and project when the page says so, and
  follows links from a workspace only when they are safe.

**Known gaps carried into M8**
- Nothing ran on ornio: the image is not built (pins `UNSET`), and the real Docker / loop / network suites,
  the doctor's probe workspace, the GitHub App and Cloudflare are untested against the real thing.
- The facts table of spec §13.12 (cgroup controllers on the tegra kernel, Codex's sandbox in a container,
  start times, memory) is empty until the first deployment.
- Backups are not in M7 ("Push is your backup").

### M6 — MCP transport

Claude Code and Codex can now talk to halugraph through **MCP tools** instead of running the command-line
client in their shell: every new project starts halugraph's MCP server for them (`.mcp.json`,
`.codex/config.toml`), and the agent waits for compiles, asks the artist questions, reports problems and
*looks at* reference pictures with tool calls. The client stays the reference and the fallback. The design
came from experiments with the real Claude Code (2.1.286 Linux, 2.1.76 Windows) and Codex (0.159.3, both
OSes) against mock models; three builders, three adversarial reviewers, two final fixes (the supersede rule,
the relay's watchdog) and a whole-suite Windows / load verification built and checked it, test-first, on
Linux and **real Windows 11**. Spec §6.5 describes it as implemented; §1, §2, §5.2–§5.4, §6.1–§6.4, §7, §9,
§10, §11 and §12 carry *(M6)* notes. Test status at the end of M6 (fresh runs after the two final fixes, one
suite after the other, same machine as M4 / M5; the opt-in real-CLI rows are from the docs check and the
documentation steward, the same day):

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | clean |
| vitest (node + ui) | 8175 passed, 43 skipped (259 files + 1 skipped) | 8166 passed, 51 skipped (259 files + 1 skipped) |
| python client tests | 335 run, 15 skipped (Windows-only) | 335 run, 22 skipped (POSIX-only) |
| build | ok — server bundle 2087 KB with no MCP package; 7 of 7 PTY packages (3.6 MB) | not run (the Linux-built bundle runs there, §11.5) |
| Playwright (38 spec files) | 256 passed (6 workers, the config's default, 4.8 min) | 254 passed, 2 skipped (the Linux-only sound-server check; the POSIX-only SIGTERM case of `mcp-fake-agent.spec.ts`, whose counterpart is the end-of-stdin case; `--workers=2`, 16.2 min) |
| opt-in real CLIs, no model (`templates/mcp-template.test.ts`) | 33 passed (Claude Code 2.1.286, Codex 0.159.3) | 32 passed, 1 skipped (the POSIX-only executable bit; Claude Code 2.1.76, Codex 0.159.3) |

Linux was green on the first run (vitest run again after the two test-only changes below: the same
counts). The first full Windows vitest run had two failures, while nothing else ran on the machine. One was
a race in a new relay test — the busy runner saw the stand-in agent CLI's exit only after the relay's
watchdog had already ended the relay, which closes the test's end of the relay's stdin; the test checked
that end after the exit, so it failed although the relay did the right thing (reproduced on both OSes by
delaying that check; the test now proves the cause from the relay's log). The other was the intermittent
Windows failure of `src/server/watcher.test.ts` (a barrier's sentinel `add` not reported within 25 s
although `fs.watch` saw the file — the steward's first run also timed out in that file; unchanged since
M4; green alone and in the re-run); not reproduced, so its timeout now names what the watcher reported for
the sentinel and the watcher's errors (Known gaps). The Windows counts above are the clean re-run. The Windows vitest suite has three more
skips than before M6's final fixes: POSIX-only relay tests (a huge unread line, unread log lines, a stdin
socket reset), each with its Windows counterpart. Every skip names its platform reason and has a
counterpart on the other platform. No process was left behind (`ps`; `Win32_Process`, relays included;
the e2e leftover guard).

**New dependency (and why)**
- `@modelcontextprotocol/client` 2.2.0 (exact, a **devDependency**; +3 packages: client, core, zod): the
  official MCP client is the conformance driver of the tests — its zod schemas check every message, and
  results are validated against each tool's `outputSchema`. It is never imported by product code: the
  server's MCP core is hand-rolled (a few hundred lines; the SDK would have added 3–26 runtime packages and
  460–770 KB to the bundle, and v2 was two months old) and the relay has no dependencies, so the shipped
  bundle gained no package.

**Server: the MCP endpoint and core (`src/server/mcp/`)**
- `GET /mcp` with `Upgrade: halugraph-mcp` → `101`, then MCP's stdio framing (one JSON-RPC message per
  line), on the agent socket / named pipe and on TCP — never on the preview origin. Only agents connect:
  the §5.3 Host / Origin check plus a refusal of any `Origin` or `Sec-Fetch-*` header (403); 405 / 400 /
  503 refusals; a plain `GET /mcp` gets an explanatory **426**. Bounded: 64 connections, an `initialize`
  deadline of 60 s, 11 MB lines, batches of 256, 256 requests in flight, 1024 subscriptions, 64 MB of
  unsent output.
- A hand-rolled core: JSON-RPC 2.0 with batches and every error code, protocol versions `2025-11-25` down to
  `2024-11-05` (never a 2026-era one; `server/discover` → -32601 so such a client falls back), progress
  (only increasing, only with a token, only while open), cancellation, a closed connection = cancel of
  everything, resources with subscriptions and change notifications, the prompts `compile` and `review`,
  logging.
- **25 tools**, 1:1 with the client's commands (`snake_case`, the options as arguments) plus
  `get_attachment` — PNG / JPEG / GIF / WebP attachments up to 4 MB as MCP **image content**, so the agent
  sees a reference sketch directly. Each tool calls the function its HTTP route calls (`createAgentOps` in
  `http.ts`). Every result carries `structuredContent` plus its JSON text (Claude Code shows the model only
  the former); refusals are `isError` results `{error, hint, status}`; `set_status` refuses the key
  `compile`.
- **Waits below each CLI's limit**: `wait_for_event` and the waiting dialog tools (`ask_user`,
  `show_dialog`, `dialog_wait`) block at most 540 s for Claude Code with auto-background off, 100 s
  otherwise, `min(540, tool_timeout_sec − 60)` for Codex (else 240 s), 50 s for other clients — from
  `clientInfo.name` and the relay's `x-halugraph-mcp-env` header; progress every 15 s keeps Claude Code's
  idle timer alive. A dialog call cut short returns `pending` and the answer arrives as an `answer` event.
  A connection blocks in one call at a time: a new waiting call **supersedes** the call still blocked on its
  connection (Codex gives up on calls without cancelling them), which answers its time-is-up result.
- **Instructions in the agent's own terms**: events read over MCP name tool calls (`compile_start
  {"id":"…"}`), never `tools/cmd/halugraph-client`; the compile text and `hello` say how process/*.md maps
  onto the tools. The client's texts are unchanged byte for byte.
- **Presence**: `AgentPresence.transport` (`cli` / `mcp`, from the last hello / wait). An MCP agent stays
  connected while its pipe is open and **disconnects at once** when it quits (no 90 s of "ready" for an
  agent that is gone); a `claude mcp list` health check never shows an agent; an agent that resumes
  without `hello` is named after its client ("Claude Code", "Codex"). The server log says "Agent connected:
  Claude Code (MCP)".
- Shutdown answers blocked MCP waits with the `shutdown` event, lets in-flight answers out (≤ 1 s) and
  closes the pipes inside the 3 s budget.

**The relay and the project template (`templates/project`)**
- `tools/cmd/halugraph-mcp.mjs`, a dependency-free Node module (Node ≥ 18) started by the CLI as `node
  tools/cmd/halugraph-mcp.mjs` — no shell, no `.cmd`, the same on Linux, macOS and Windows. It finds its
  project from its own location, trusts `util/instance.json` like the client, prefers the agent socket /
  named pipe, and copies bytes both ways without interpreting them. While halugraph is not running it
  answers the MCP handshake itself (so `claude mcp list` says *Connected* and the agent learns to ask the
  user to start halugraph), looks for halugraph in the background, and when it appears replays the session
  and sends `list_changed`, so the tools show up by themselves. Calls in flight when halugraph stops fail
  with -32000 “halugraph is not running for this project — ask the user to start it”. It ends with its
  agent CLI (also when that dies with the pipe still held open) and never piles anything up: back-pressure
  both ways, capped lines, queue, subscriptions and logs, a stall timeout each way and a 1 GiB ceiling.
- `.mcp.json`; `.claude/settings.json` enables that server, allows `mcp__halugraph` and turns Claude Code's
  auto-background of long MCP calls off; `.codex/config.toml` gets `[mcp_servers.halugraph]` with
  `tool_timeout_sec = 600` (Codex's default is 300 s, not the 60 s assumed in M5), auto-approval and the env
  table that tells the relay that limit. All of it takes effect once the folder is trusted.
- AGENTS.md §13 *MCP tools* (the loop over MCP, never two waits, what to do with "moved to the
  background"), still under the 19000-byte budget; the new reference `tools/doc/halugraph-mcp.md`;
  `process/compile.md` maps the commands onto the tools and uses `get_attachment` for reference pictures.

**UI**
- The Agent panel and Welcome say **Connected via MCP** / **Connected via the command-line client** (with
  a plain-words tooltip); the status bar shows a tiny **MCP** tag and the sentence in its tooltip; the menu
  bar's agent chip says it in its tooltip ("Claude Code is connected via MCP. It is waiting for work.").
  Nothing shows while no agent is connected or for an older server.

**Notable fixes** (found while building, reviewing and load-testing; each test-first and mutation-checked)
- Two ways to **lose an agent event** over MCP — a cancel arriving while the result was on its way out, and
  a socket destroyed just before the result was written — found by seeded race tests: a result that cannot
  be delivered now puts its event back at the front of the queue (or turns a dialog answer into an `answer`
  event).
- A **dialog answer could arrive twice** (`ask_user` pending → the answer event taken → a cancelled
  `dialog_wait` read queued it again): an answer is queued only when every live waiter it reached failed.
- Error hints told MCP agents to run `tools/cmd/halugraph-client wait` (real Claude Code showed it to the
  model, which would start a second wait loop over HTTP): hints over MCP name the tools.
- A FIFO or a link to `/dev/zero` as `util/instance.json` **hung the relay** for good (no answer, no exit on
  end of stdin, SIGINT or SIGTERM; 1.5 GB in 5 s) — and the python client the same way (5 GB in 5 s): both
  read only a regular file of at most 1 MiB now.
- **Reconnect storm**: against a halugraph that accepted and dropped each connection the relay reconnected
  every 250 ms (24–30 connections in 6 s, each with three `list_changed`); the backoff now resets only after
  a connection that lasted 5 s (5 connections in 6 s). A line from halugraph that is not JSON is dropped
  instead of reaching the client's stdout.
- **Codex's abandoned calls took the next event**: Codex drops a call at its `tool_timeout_sec` without a
  cancel, and that call stayed the oldest waiter on the open pipe — the next event or dialog answer went
  into a response nobody read, even after the agent called `wait_for_event` again (reproduced by the docs
  check through the seeded relay, Linux and Windows). Now every `wait_for_event` and every waiting
  `ask_user` / `show_dialog` / `dialog_wait` supersedes the call still blocked on its connection, whatever
  its tool: the old call is withdrawn like a cancel (a held event back to the front of the queue, a held
  answer becomes the `answer` event, once) and answers `timeout` / `pending` / the dialog still `open`; the
  new call gets what comes next. Other connections and HTTP long-polls are untouched. 16 new tests (the
  Codex scenario in-process and through the real relay, the dialog and cross-tool variants, a seeded race);
  `bridge.noEvent()` is the superseded wait's answer.
- **The relay defends itself.** Once, two relays orphaned under `/init` were seen growing (one at 13.8 GB,
  99 % CPU) during a review run. The old relay reproduces every symptom with a `util/instance.json` linked
  to `/dev/zero` (the bug fixed above; a probe of that review wrote one the same minute) — very likely the
  cause, not proven for those two processes. A watchdog cannot help there (a blocked event loop runs no
  timer), so the fix has three layers: the one file the relay reads is read with a fixed size (a source
  guard forbids whole-file reads); a watchdog every 2 s ends the relay when the agent CLI that started it is
  gone although stdin never ended (POSIX: a new parent; Windows: that pid no longer runs), when stdout takes
  nothing for 2 minutes, or above 1 GiB, and drops a halugraph that takes nothing for 2 minutes; every
  buffer is bounded (back-pressure both ways, 64 MB unsent, 64 MB lines from halugraph, 16 MB client lines
  → -32600 “Message too large”, a 16 MB queue while connecting, 1024 remembered subscriptions, 1 MB of
  unread log). Offline, a burst of calls costs one connection attempt, not one each; stdout EPIPE and stdin
  errors end it cleanly. `HALUGRAPH_MCP_TEST_LIMITS` can only lower the limits, so the tests run in seconds.
- **UI**: the Compile button could go back to “Queued…” while the agent was already compiling — on a busy
  machine the answer to the compile request arrived after the live update; the live state now wins.
- A launcher test **started the real Claude Code** (twice; it stopped at its trust question): its shell
  used the user's `HOME`, whose `~/.bashrc` put the real `claude` before the fakes. Test shells now get an
  empty temp `HOME`, and the test asks the shell where it finds the CLI before launching.

**Tests and harness**
- `src/server/mcp`: unit tests of every module, an in-memory session with seeded races ("answered or
  queued, exactly once"; superseded calls), the real server driven by the official client over the agent
  socket / named pipe (`integration.test.ts`), and the same behind the seeded relay started exactly as the
  CLIs start it (`relay.test.ts`: Codex dropping calls without a cancel; every relay exits by itself and is
  gone from `ps` / `Win32_Process`).
- `templates/mcp-relay.test.ts` (the relay against a fake halugraph: byte-exact piping, offline start,
  replay, trust rules, junk lines, the storm, exits, and its defences — a parent killed hard while another
  process holds its pipes, clients and a halugraph that stop reading, every limit, no spinning) and `templates/mcp-template.test.ts` (the config
  files against spec §6.5). Opt-in, with a scratch home and no model: real `claude mcp list`
  (`HALUGRAPH_TEST_CLAUDE`) and `codex mcp get` / `codex debug prompt-input` (`HALUGRAPH_TEST_CODEX`);
  `HALUGRAPH_TEST_RELAY_NODE` runs the relay suites on Node 18 (green on Linux).
- e2e: `mcp-compile-loop.spec.ts` — the compile loop over MCP with a scripted fake agent on the official
  client (`e2e/fake-agents/mcp-agent.mjs`, through the project's relay): *connected via MCP*, F5, a
  reference picture as image content, a question answered in the UI, a problem in Problems, the Preview, a
  server restart mid-wait, and the presence drop when the agent quits (0.1 s on Linux, 0.4–0.9 s on
  Windows; an MCP e2e test now takes ~5 s on Linux and 8–16 s on Windows instead of ~100 s). `mcp-fake-agent.spec.ts` tests the fake
  agent itself. The leftover guard records the agent's and the relay's pids, so Windows sees a leaked relay.
- `hlg.restart()` restarts a test's server on the same project, world, environment and port; a failed UI
  build in the global setup leaves no temp folders.
- **Load-robust e2e**: five full Linux runs under a CPU burner (load 25–40) found a flake in each of the
  first three; short-lived texts are now recorded in the page (`e2e/transient.ts`), debounce and
  undo-burst checks follow the page's own timeline, the terminal paste test waits for the pasted line, and
  a new e2e test pins the late compile answer by holding the real response.

**Documentation**
- Spec §6.5 rewritten as implemented (the relay, the endpoint and its guards, the protocol details, the
  tools, the caps, events in the MCP dialect, presence, the template, the tests); the `/mcp` row in §5.4,
  the upgrade guards in §5.3, presence and dialogs in §6.3 / §6.4, the UI in §7, the MCP tests in §9 /
  §9.1, Windows in §10. `docs/architecture.md` has an MCP layer with its flows; the shared types' JSDoc
  states the presence and header rules. `src/server/mcp/README.md` is the server-side reference.
- User guide: the agent page (a new *Connected via MCP* section), getting started, terminal and agents (the
  trust question that switches it on, Claude Code's own MCP question), troubleshooting (a new *MCP* part:
  not connected via MCP, "moved to the background", Codex's time-out), the FAQ (*What is MCP?*), the
  editor page, the glossary and the project tree explain the MCP connection and the "via MCP" line;
  `src/ui/panels/docs/mcp.test.ts` reads the quoted words and numbers from the product.
- Docs check (adversarial, against a live server driven through the seeded relay by the official client on
  Linux and real Windows, the relay also on Node 18.20.8, plus `claude mcp list` / `codex mcp list` in
  scratch homes): fixed the agent reference's Codex time-out row (it blamed an unloaded config and promised
  the event stays queued — which led to the supersede fix above), the error-code and `get_attachment` details of §6.5, the claims
  that every compile uses Python and that an MCP agent resumes by itself after halugraph restarts, and the
  `Esc` promise (verified for Claude Code only).

**Known gaps carried into M7+**
- No run with a real model yet (M8): whether Claude Code and Codex keep the `wait_for_event` loop over MCP
  and follow AGENTS.md §13's "moved to the background" rule is unverified.
- Claude Code 2.1.76 (the Windows test machine's version) passes no `.claude/settings.json` environment to
  the relay in `claude mcp list`, so it would get the 100 s cap; whether an interactive 2.1.76 session does,
  and which Claude Code version first backgrounds MCP calls, are unknown (the cap could key on
  `clientInfo.version`).
- Inherent: a result the server already wrote is dropped by a client that cancels at that moment (the
  HTTP long-poll has the same window); the caps keep Codex, which never cancels, out of it.
- …but only while `.codex/config.toml`'s two numbers match. With `tool_timeout_sec` below the cap derived
  from `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`, Codex gives up on a wait halugraph still holds. Its next call
  supersedes that one, but an event or answer that arrives between Codex giving up and that next call
  still goes into the abandoned call and is lost (halugraph cannot see a time-out the client keeps to
  itself): only equal numbers (600 / 600, as seeded) prevent it, and the agent's reference and the user
  guide say so. Also inherent: when a held event, a newer event and a superseding call land in one
  synchronous run, the two events are handed out in swapped order (each once).
- Projects made before M6 are not upgraded: starting halugraph adds no files, so they keep the client;
  `halugraph init` on one restores `.mcp.json`, the relay and its doc, but not the `.claude/settings.json` /
  `.codex/config.toml` entries or AGENTS.md §13 (existing files are never changed). An upgrade path is open.
- The relay's watchdog cannot run while its event loop is stuck in a system call (a file system hanging
  on a network drive; a worker thread could watch it for ≈ 13 MB more per relay). On Windows Node writes
  stdio pipes synchronously: a client that is alive but never reads holds the relay in that write (no
  growth, no CPU) until it reads or its end of the pipe closes — for good if the CLI died while another
  process keeps that end open. A dead parent's pid reused on Windows within the 2 s look goes unnoticed (end
  of stdin still ends the relay). A CLI that started the relay through a launcher that exits at once would
  see it end within 2 s (Claude Code and Codex start it directly).
- The relay's fast path forwards a line whose start and closing `}` look right but whose middle is junk
  (only a server writing garbage inside one message could do that). The relay and the client read
  `util/instance.json` synchronously (a hung network file system would block them).
- Node 18 was run on Linux only; macOS not at all.
- Windows, not M6's code: in the final verification's first full vitest run, `src/server/watcher.test.ts`
  saw no `add` for a new graph file within 25 s although `fs.watch` reported the file at once — so the
  watcher either dropped the event or reported it as something else (the steward's first run had a 25 s
  timeout in the same file). Not reproduced alone or in re-runs; the barrier's timeout now names what the
  watcher reported and its errors, so the next occurrence says which.
- The `/mcp` refusals (like `/ws` and the terminal routes) end the socket and destroy it at once; every
  refusal body arrived in the tests (Windows pipe included), but waiting for `finish` would be sturdier.
- Terminal: an Enter typed within milliseconds of the context menu's Paste reaches the shell before the
  pasted text (the clipboard read is asynchronous).

### Project renamed to halugraph

The product is now called **halugraph** (short form **hlg**). This is a clean break: there is no
compatibility code for the earlier names.

- **Commands.** The server is `halugraph <folder>` (`bin/halugraph.js`, `bin/halugraph.cmd` on Windows; also
  `halugraph init | list | stop`). The agent client in every project is `tools/cmd/halugraph-client` (+
  `halugraph-client.cmd`), documented in `tools/doc/halugraph-client.md`; Codex's rule file is
  `.codex/rules/halugraph.rules`.
- **Project file.** A project is a folder with a `.hlg` file (YAML: `halugraph` version, name, description,
  main graph, created). The `GET /api/all` / `POST /api/save` field is `hlg`.
- **Home folder and environment.** Instances are registered under `~/.halugraph` (`HALUGRAPH_HOME`). Every
  environment variable starts with `HALUGRAPH_`: `HALUGRAPH_PORT`, `HALUGRAPH_PREVIEW_PORT`, `HALUGRAPH_POLL`,
  `HALUGRAPH_UI_DIR`, `HALUGRAPH_MAX_ATTACHMENT_MB`, `HALUGRAPH_NO_TERMINAL`, `HALUGRAPH_FROM_SOURCE`, and
  for the client and terminals `HALUGRAPH_ROOT`, `HALUGRAPH_URL`, `HALUGRAPH_PYTHON`. Terminal tabs set
  `TERM_PROGRAM=halugraph`.
- **Generated apps.** The runtime is `src/hlg-runtime.ts` (`HLG_RUNTIME_VERSION`), the default styles use
  `hlg-*` classes and `--hlg-*` CSS variables, and the seeded node types describe those names.
- **Wire names.** Request headers `x-halugraph-client` and `x-halugraph-terminal-token`, the preview header
  `X-Halugraph-Build`, the drag-and-drop types `application/x-halugraph-*`, and the `halugraph-sketch`
  keyword of the scene embedded in sketch PNGs.
- **No compatibility with projects created before the rename.** Such a folder has no `.hlg` file, so
  `halugraph <folder>` initializes it as a new project, adding the missing files next to the old ones
  (existing files such as `AGENTS.md` are kept, so the agent would follow outdated instructions). Create a
  fresh project and copy your own `graphs/` and `assets/` into it. Sketches saved before open in the sketch
  pad as a background picture, not as editable strokes.

### M5 — integrated terminal & agent launcher

The web UI has terminal tabs — real shells on the server's machine, in the project folder — and a
**Start agent** launcher that starts Claude Code or Codex in one, so an artist never needs a terminal
window of their own. Built test-first on Linux and verified on **real Windows 11** (ConPTY: cmd, Windows
PowerShell and Git Bash) through `scripts/win-test.mjs`; four builders, four adversarial reviewers and a
Windows e2e pass. Spec §11 describes it as implemented; §5.1, §5.3, §5.4, §6, §7 and §9 carry *(M5)*
notes. Test status at the end of M5 (fresh runs of the final docs check; Windows Playwright from the docs
steward's run the same day):

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | clean |
| vitest (node + ui) | 7641 passed, 39 skipped (246 files) | 7639 passed, 40 skipped (246 files) |
| python client tests | 330 run, 15 skipped | 330 run, 20 skipped |
| build | ok (7 of 7 PTY packages, 3.6 MB) | not run (a Linux-built bundle opened a ConPTY on real Windows, spec §11.5) |
| Playwright (36 spec files) | 230 passed (`--workers=3`, 5.9 min) | 229 passed, 1 skipped (the Linux-only sound-server check; `--workers=2`, 17.5 min) |

Every skip names its platform reason and has a counterpart on the other platform. No processes were left
behind (`ps`; `Win32_Process`; the e2e leftover guard).

**New dependencies (and why)**
- `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0, `addon-search` 0.16.0, `addon-unicode11` 0.9.0,
  `addon-web-links` 0.12.0 (exact): the terminal renderer. Lazy-loaded on the first terminal: a separate
  391.9 kB chunk (102.4 kB gzipped) + 3.9 kB CSS; the main bundle grew 2974.4 → 3037.6 kB (935.2 → 955.5 kB
  gzipped) for the terminal glue and the launcher together.
- `@lydell/node-pty` 1.2.0-beta.15 (exact, an optionalDependency): Microsoft's node-pty 1.2 binaries as
  per-platform prebuilt packages — no compiler, no install scripts, Node-ABI independent, ConPTY on
  Windows. Upstream `node-pty` 1.1 has no Linux prebuilds (needs a compiler); the homebridge fork downloads
  per-ABI binaries at install time.

**Terminals (server: `src/server/terminal/`)**
- PTY sessions in the project root: `REST /api/terminals`, `DELETE /api/terminals/<id>`, the WebSocket
  `/ws/terminal/<id>?token=` (binary PTY bytes + JSON control: resize, replay start / end, exit, title),
  `ServerState.terminals`, `ProjectInfo.terminal`. The default shell is the login shell (`$SHELL -l`, else
  `/bin/sh -l`); on Windows Git Bash (never WSL's `bash.exe`), else PowerShell, else cmd. Shells get
  `HALUGRAPH_URL`, `HALUGRAPH_ROOT`, `TERM=xterm-256color`, and `LANG=C.UTF-8` when no locale is set.
- Backends tried lazily: `@lydell/node-pty` → `node-pty` → a stdlib python `pty` helper (Linux / macOS) →
  "unavailable" with every reason (the UI then shows the manual instructions).
- Sessions survive reloads: a 1 MiB replay buffer sent whole on attach between `replay start / end`
  frames (≤ 64 KiB each); ids `t<n>-<hex6>`, never reused across restarts; at most 8 running sessions
  (409) and 16 exited ones kept; OSC titles; several browser tabs per session; output flow control (the PTY
  pauses while a client has > 1 MiB unsent; a client stuck 15 s is dropped).
- The whole process tree ends with the tab and with the server (< 3 s): POSIX SIGHUP + SIGCONT, SIGKILL
  after 800 ms; Windows — list the console's processes, `taskkill /T /F` the tree, end the rest, then close
  the pseudo console, and an orphan sweep for what MSYS left suspended.
- Security: terminals are on only when the server listens on loopback (`--no-terminal` /
  `HALUGRAPH_NO_TERMINAL=1` turn them off; a non-loopback `--host` needs `--allow-remote-terminal`, which
  prints a WARNING; otherwise the CLI prints why they are unavailable, on stderr); TCP only (404 on the
  agent socket / pipe; never on the preview origin); a per-start secret token embedded in the UI page and
  required on every terminal route (403); 503 with the reason while unavailable.
- Packaging: `scripts/build.mjs` ships `@lydell/node-pty` and all six platform packages (3.6 MB) into
  `dist/server/node_modules/`, so wip builds open terminals without `npm install` (verified on Linux and
  Windows; the macOS packages ship but macOS is untested); other platforms' packages come from `npm pack` into a cache, checked against the lockfile's
  sha512 (`--no-pty` skips; `make-wip.mjs` refuses an incomplete set).

**Terminal UI (`src/ui/terminal/`)**
- Terminal tabs (`terminal:<id>`) in the bottom dock: `` Ctrl+` `` shows the terminal (or leaves it,
  inside one), `` Ctrl+Shift+` `` opens a new one, View → Terminal / New terminal. **The Agent panel moved
  to Ctrl+Shift+Y.**
- Inside a terminal every key goes to the shell — F5 does not compile, Ctrl+S does not save, Ctrl+P does
  not open quick open (checked with real key events in Chromium); leaving the page while a terminal has the
  keyboard asks first, because the browser never gives a page Ctrl+W.
- Themed from the app (dark / light, live), find (Ctrl+Shift+F), clickable links (project graph and node
  type paths open their editors), copy / paste (Ctrl+Shift+C / V; Ctrl+V and Ctrl+C-with-selection on a
  Windows server), right-click menu, a status strip, Restart, closing with a confirmation while a process
  runs, **Ended** tabs (with Restart) after a server restart.
- No garbage after a reload: xterm's answers to terminal queries found in the replayed output are dropped
  until xterm has parsed the replay.

**Agent launcher (`src/ui/launcher/`, `src/server/terminal/agents.ts`)**
- **Start agent** in the Agent panel, on Welcome, in the Preview's empty state, in the status bar and in
  tutorial step 10: **Claude Code**, **Codex** or **Manual instructions**, each with its state (*Ready ·
  2.1.285*, *Not installed*, *Needs an update*), the npm command to install / update, *Open a terminal* and
  *Check again*; the choice is remembered per project.
- The server finds `claude` / `codex` on its PATH (`where`-like on Windows: PATHEXT, quoted entries,
  `%VAR%`), reads `--version` (5 s, the whole tree killed on timeout; cached 10 s, `?refresh=1` looks
  again), flags the obsolete 2025 Codex (`0.1.x`: reads codex.md, no sandbox) with `npm i -g
  @openai/codex@latest`, and types `claude "Read AGENTS.md and strictly follow it."` into the login shell
  once its prompt is out — so the tab stays usable after the agent exits. On Windows PowerShell types
  `codex.cmd` (the `.ps1` shim fails under the default policy), Git Bash without npm's sh shim types
  `cmd //c codex.cmd` (bash cannot start a `.cmd` from a folder with a space).
- The launch follows the agent to *connected* (its `hello`), says after 25 s that it may be asking
  something in its tab, and explains the one-time trust question with Claude Code's real wording.

**Codex (`templates/project`, the client, the server's instructions)**
- New projects get `.codex/config.toml` (workspace-write sandbox, on-request approvals, network off) and
  `.codex/rules/halugraph.rules` (lets exactly the agent client out of Codex's sandbox, which blocks
  loopback and unix sockets) — checked with the real codex-cli 0.159.2 (`execpolicy check`, and end to end
  against a mock model: trusted → connected; without the rules → blocked; untrusted → read-only).
- AGENTS.md §12 Codex: `hello --name Codex`, `wait --timeout 280`, keep polling a running wait, never start
  a second one. The client recognises Codex's sandbox (`CODEX_SANDBOX_NETWORK_DISABLED=1`): exit 2 "cannot
  reach halugraph from inside the Codex sandbox" with a trust hint, instead of exit 3 and a 9-minute
  `ping --wait`.
- The server's `hello` and `timeout` instructions are agent-aware: Claude Code waits with the Bash tool's
  600000 ms timeout, Codex with `--timeout 280` and session polling; an unknown agent gets both rules.

**Notable review fixes** (each test-first and mutation-checked; details in the area PROCESS.md logs)
- Windows: deleting a terminal while a paste was still queued **crashed the server** (`write EOF`:
  node-pty's input pipe had no error handler).
- Windows: closing a Git Bash tab sometimes left frozen `git.exe`, `bash` or MSYS fork processes holding a
  hidden console forever (about once per e2e run) — fixed by the new kill order and the orphan sweep; a
  program a shell started with a console of its own now ends with the tab too.
- POSIX: jobs ignoring SIGHUP (`nohup`) outlived a server killed hard — a small reaper helper now ends the
  trees however the server dies (Windows: measured clean, the pseudo consoles close with the server).
- Input floods: a client sending 1 MiB frames in a loop grew the server by ~240 MB per 200 MiB, and a
  paste into a program that was not reading spun a CPU core — the server now pauses that WebSocket above
  1 MiB pending (memory stays ~2 MiB) and node-pty's retry backs off.
- A paste over 1 MiB was lost (one oversized frame; the server closed the connection) — the UI now sends
  ≤ 256 KiB frames cut between UTF-8 characters (2 MiB arrives byte-exact).
- Open pages kept a stale token after a server restart (403 on Restart / New terminal / launch) — a 403
  now re-reads the token from the server's page and retries once.
- `npm run dev` had no working terminals — a serve-only Vite plugin (`scripts/viteTerminalToken.mjs`)
  copies the backend's token into Vite's page.
- The token is only in pages served over TCP (not through the agent socket); a `--host` name counts as
  local only when every address it resolves to is loopback.
- Server stop with a terminal open on Windows: 1.6 s (it was 2.7 s): node-pty's helper no longer
  inherits the server's tsx / preload flags.
- Launcher: *Check again* really looks again; a refused launch (e.g. the 8-terminal cap) fails at once and
  says why; the trust note now says **Yes, I trust this folder** with the arrow keys (Claude Code 2.1.285
  selects *No, exit* first; 2.1.76 selected *Yes*) and Codex's *1. Trust and continue*; no accidental second agent from the
  one-click paths; *Do it for me* explains when it cannot start.
- Terminal screen reader mode (right-click menu / palette); stricter Claude version parsing; Windows PATH
  entries in quotes may contain `;`; PTY packaging works offline and fails fast.
- Graph editor (found by the Windows e2e run): Esc during a right-drag from a port, then the release, no
  longer opens the canvas menu (Windows fires `contextmenu` on release).

**Tests and harness**
- Real-PTY tests for every backend and shell on both OSes (kill and orphan checks with `ps` /
  `Win32_Process`), REST / WebSocket / security through a real server, `cli.test.ts` hard-kill tests, the
  typed launch line through real sh, bash, zsh, cmd, PowerShell and Git Bash.
- e2e: `terminal.spec.ts`, `terminal-real-use.spec.ts` (fast typing, a 2 MiB paste, vim / less, mouse
  reporting, a resize storm, two tabs, Ctrl+C / D / Z, a server restart with the page open, 50 terminals
  without leaks) and `launcher.spec.ts` with **fake agent CLIs** (`e2e/fake-agents/`, `startProject({
  fakeAgents })`, `HALUGRAPH_AGENT_PATH`).
- The e2e run fails when anything a test started outlives it (a ledger of launched servers checked at
  teardown, including terminal children and orphaned Windows pseudo consoles).
- `e2e/parent-watch.mjs` acts on the main thread only: node-pty reads ConPTY output in a worker thread
  that inherits `--import`, and the preload had been exiting it — every terminal of a test server stayed
  blank on Windows.

**Documentation**
- Spec §11 rewritten as implemented (terminal panel, sessions, protocol, security, PTY backend and
  packaging, agent launcher, Codex, measured platform facts, tests); *(M5)* notes in §2 (`.codex/`),
  §5.1 (`--no-terminal`, `--allow-remote-terminal`, `HALUGRAPH_NO_TERMINAL`, the stderr lines), §5.2–§5.4
  (terminal routes, token, WebSocket), §6.1 / §6.2 (Codex sandbox exit 2, agent-aware waiting), §7 (tabs,
  launcher placements, keys), §9 and §10. `docs/architecture.md` has a Terminal layer with its flows; the
  shared types' JSDoc now states the real session ids, replay framing and limits.
- User guide: a new page *Terminal and agent launcher* (`docs/user/terminal-and-agents.md`); keyboard &
  mouse has the terminal keys and the Agent panel's new Ctrl+Shift+Y.

**Known gaps carried into M6+**
- Any local process that can reach the TCP port (another user on a shared machine included) can read the
  terminal token from `GET /`; a stronger secret (out-of-band, or a peer-uid check, which would break the
  Windows-browser-to-WSL setup) needs a product decision.
- The Codex allow rule trusts `tools/cmd/halugraph-client`, a file the sandboxed agent could edit (AGENTS.md
  forbids it; nothing technical prevents it).
- Windows: pasted input reaches a program at ~6–7 KB/s under ConPTY; Git Bash sometimes loses the first key
  after a resize, or a Ctrl+C while a program waits for input (press it again); typed emoji arrive as
  U+FFFD in Git Bash (always) and Windows PowerShell (sometimes). A server killed hard on Windows runs no orphan sweep.
- The launch types the bare CLI name: a login shell whose profile changes PATH could run another copy than
  the one detected. An agent CLI that exits while its shell stays (e.g. *No, exit* at the trust question)
  is visible only as "no hello after 25 s".
- No real Claude Code or Codex session with a real model was run (fake CLIs and a mock model); Codex on
  Windows, macOS, and real-key capture in Chrome / Edge on Windows and macOS are untested.

### M4 — Windows support

halugraph now runs on Windows (10 and 11; verified on Windows 11) as well as Linux: the server, the CLI, the web UI, the agent client,
the project template and the compile procedure, with Claude Code working in Git Bash. Everything was built
test-first and verified on **real Windows** (Windows Node 22.20, Git for Windows 2.44, Python 3.11) through
WSL interop with the new `scripts/win-test.mjs`. Spec §10 describes it as implemented; the contract changes
are marked *(M4)* throughout `docs/spec.md`. Test status at the end of M4 (fresh runs):

| | Linux | Windows |
|---|---|---|
| typecheck (repo + templates) | clean | clean |
| vitest (node + ui) | 6814 passed, 24 skipped (219 files) | 6836 passed, 13 skipped (219 files) |
| python client tests | 321 run, 15 skipped | 321 run, 20 skipped |
| Playwright | 197 passed | 196 passed, 1 skipped (a Linux-only sound-server check; an earlier run of the day) |

Every skip names its platform reason and has a counterpart test on the other platform.

**Transport, process and launchers (`src/server`, `bin/`)**
- The agent socket on Windows is the named pipe `\\.\pipe\halugraph-<hash>` (the root lower-cased first, so
  every spelling of a folder is one pipe and one start lock); a taken pipe name → TCP only. Its access rules
  (others may only read, which cannot send a request) are pinned by a Windows test. The python client uses
  TCP on Windows.
- `ProjectInfo.platform` (the server's `process.platform`) in `GET /api/project`, the state, the WebSocket
  state and the `hello` answer.
- Ctrl+C, Ctrl+Break and closing the console window stop the server gracefully on Windows; a stop after
  the terminal is gone no longer crashes on EPIPE (also on POSIX). `halugraph stop`, `scripts/dev.mjs` and
  the test harnesses stop servers with `POST /api/shutdown` there.
- `bin/halugraph.cmd` for cmd.exe / PowerShell (also in wip builds, whose README has Windows lines); the
  server bundle built on Linux runs on Windows Node.
- The “Start your agent” line is written for the shell halugraph was started from, with the same functions
  as the UI's connect card (`src/shared/shellCommands.ts`): `cd /d "…" && claude` in cmd.exe,
  `Set-Location -LiteralPath '…'; claude` in PowerShell, `cd '/c/…' && claude` in Git Bash, each naming
  its shell. `halugraph init`'s `Start it with:` line quotes the root for that shell too, and so does the
  “Compile … is waiting for an agent” warning (it printed the POSIX `cd '…' && claude` on Windows).
- Ports on Windows: halugraph no longer takes over another program's port (Windows lets a program bind
  127.0.0.1:P while another listens on 0.0.0.0:P — now a port where something answers counts as busy), and
  ports in Windows' excluded ranges (Hyper-V / WSL / Docker) are skipped, or explained with the `netsh`
  command when given explicitly.
- `--open`: `$BROWSER` lists use `;` on Windows and may quote a path with spaces; `%` in the URL can no
  longer expand as a cmd.exe variable.
- `scripts/dev.mjs` works on Windows (Vite no longer hangs on a shared piped stdin).

**Filesystem, git and watching (`src/server`)**
- Saves retry while antivirus, the indexer, an editor or a sync client holds a file for a moment (≈ 2.8 s
  at most). A file still held → 409 “another program is holding the file” with a hint instead of a 500
  “internal error” (POSIX permission problems and read-only file systems → 500 with a hint).
- A graph file with the read-only attribute is saved on Windows as on Linux / macOS, and stays read-only.
- Folder removals retry as a whole with a bound (Node's own `fs.rm` retries grow exponentially with the
  folder depth: a locked folder could have hung the server's start-up clean-up).
- chmod is a no-op on Windows; `tools/cmd/*` is committed as executable (100755) even from Windows.
- Path checks are case-insensitive on Windows and understand both separators, drive letters, UNC paths and
  `\\?\`; `:`, `\` and (on Windows) trailing dots / spaces never reach the disk.
- Graphs and node types are found by their exact spelling: deleting `Main` can no longer delete `main` on
  a case-insensitive disk (seen on Windows; macOS had the same exposure).
- The project root is shown with its on-disk letter case and an upper-case drive letter on Windows; subst
  and mapped network drives keep their letter.
- **Names Windows cannot store** (`con`, `aux`, `nul`, `com1`, `lpt1`, … also `aux.v2`, or a name ending in
  a dot) are refused when a graph or node type is created or renamed — 400 from the server, a clear message
  in every UI dialog — on every platform, so a project made on Linux / macOS always opens on Windows.
  Existing files keep working.
- git: saves no longer fail under `core.autocrlf=true` + `core.safecrlf=true` (also on Linux); long paths
  (> 260 characters) work with Git for Windows; unicode names are never quoted.
- New projects get a `.gitattributes`: LF everywhere, CRLF for batch files, attachments and media binary.
- The watcher polls automatically for projects on network shares, mapped drives and WSL paths opened from
  Windows. Fixed: an own delete + re-create could be reported as an external delete.
- Seeded compile folders work without the Windows symlink privilege (links become copies / junctions); a
  compile folder a program is working in gives “could not be deleted … close it and try again”.
- A refused upload's 413 now reaches the client on Windows (it was a connection reset): the rest of the
  body is drained first.

**Security**
- Static files are served under their one real name: on Windows `/preview/<id>/ENV~1` returned `.env`
  (8.3 short names) and named streams (`index.html:hidden`) were readable. The preview listener and the UI
  now refuse short names, streams, trailing dots, device names and junctions (`staticGuard.ts`);
  `/api/assets` was already safe and is now tested for every alias.

**Agent client and project template (`templates/project`)**
- `tools/cmd/halugraph-client` launches itself: its first lines find a working python 3.8+ (`$HALUGRAPH_PYTHON`,
  python3, python, `py -3`; the Microsoft Store stub is skipped; exit 127 with a hint when there is none),
  and in Git Bash it converts paths and keeps message text literal (Git Bash rewrote `"/preview/latest"`
  into `C:/Program Files/Git/preview/latest`). `tools\cmd\halugraph-client.cmd` covers cmd.exe / PowerShell.
  Every documented command is unchanged.
- On Windows the client talks TCP, writes UTF-8 on any console code page, ends a blocking `wait` at once
  on Ctrl+C / Ctrl+Break (130) and detects a stale instance.json without killing anything.
- AGENTS.md §11 (Windows) and compile.md send the agent to Claude Code's **Bash tool** (Git Bash): its
  PowerShell tool breaks `cp a b dir/`, `diff`, `grep` and `node -e` quoting. `.claude/settings.json`
  pre-approves `python tools/cmd/halugraph-client *` and the client in the PowerShell tool.
- The compile procedure runs verbatim in Git Bash with Windows Node (tested on real Windows, including a
  real `npm install` of the agent toolchain); a test guards against `/`-leading arguments MSYS would
  rewrite. The two documented TS7016 fixes are now tested.

**Web UI (`src/ui`)**
- The Agent connect card, Welcome, Preview and the tutorial's connect step write the terminal commands for
  the server's computer; on Windows you pick PowerShell (default), Command Prompt or Git Bash, remembered in
  the browser, with quoting that survives spaces, `&`, `%`, apostrophes, typographic quotes, `$` and
  non-Latin letters (checked in the real shells).
- Compiles → Copy folder path uses backslashes on Windows.
- The Windows shell buttons' accessible names contain their visible labels (“Command Prompt (cmd)”).

**Repository and tests**
- `.gitattributes` for the repo (LF everywhere, CRLF for `*.cmd` / `*.bat` in any letter case, binary
  media), and `scripts/repo-hygiene.test.ts`: no case-only path or module collisions (the UI's
  `NodeReference.tsx` next to `nodeReference.ts` broke `tsc` on Windows — the model is now
  `nodeReferenceModel.ts`), no Windows-illegal or device names, paths under 200 characters, line endings as
  declared.
- `scripts/win-test.mjs` (run any command on real Windows from WSL, one checkout per key) and
  `scripts/test-py.mjs` (`npm run test:py` with a probed python, also on Windows).
- The test and e2e harnesses work on Windows: detached watched servers (Node's kill-on-close job object),
  real console Ctrl+C / Ctrl+Break, `taskkill`, bounded temp-folder removal, test ports below the ephemeral
  range.
- e2e browsers use a fake sound output (`--disable-audio-output`; a stalled PulseAudio delayed `playing`
  by 5 s); the 2000-stroke sketch test measures main-thread CPU instead of frame times; a failed test
  whose page lost the app's own files names them; `cpuMs` measures correctly on Windows' 15.6 ms thread
  clock.

**Documentation**
- README: a Windows quick start for Command Prompt and PowerShell (`npm.cmd` there, because Windows'
  default setting refuses PowerShell's `npm` script; the profile folder quoted, so a user name with a space
  works).
- User guide: a Windows section in Getting started (install Node, Git for Windows, Python and Claude Code;
  start halugraph from PowerShell, Command Prompt or Git Bash with the real startup lines; connect Claude
  Code with the connect card's shell buttons) and Windows troubleshooting (script policy, `python3` opening
  the Microsoft Store, WSL's `bash` vs Git Bash, the agent in PowerShell, files held by antivirus or sync
  clients, OneDrive folders, long paths, firewall / SmartScreen, reserved ports, names Windows refuses,
  “Terminate batch job”, exit 127 / `HALUGRAPH_PYTHON`); the agent page covers Git Bash, the `.cmd` client
  and UTF-8 in Windows PowerShell 5.1. The FAQ no longer sends Windows users to WSL.
- `src/ui/panels/docs/windows.test.ts` keeps the quoted start lines, connect-card commands and Windows
  messages identical to the product's; `scripts/doc-commands.test.ts` requires every documented
  `%USERPROFILE%` / `$env:USERPROFILE` argument to be quoted (docs and the wip README generator).

**Known gaps carried into M5+**
- macOS is still untested, and Windows 10 was never run (only Windows 11). No live Claude Code session was run on Windows (the permission rules and the
  procedures were checked by running the documented commands in Git Bash and PowerShell).
- Under heavy parallel load on Windows, `fs.watch` events can reach halugraph seconds late (the watcher
  tests allow 25 s there), and in one full run a watcher wait timed out although the raw events had
  arrived; lost events (a ReadDirectoryChangesW overflow) are not detected — `--poll` is the workaround.
- A network share owned by another Windows user may be refused by git (“dubious ownership”): add it to
  git's `safe.directory`. Not verified: `LongPathsEnabled=0` machines with a project root over 260
  characters, a second Windows user against the pipe, the real Microsoft Store stub, an interactive
  mintty Ctrl+C, a folder case-rename while Explorer holds the old folder.
- One client call through Git Bash costs 0.6–1 s on Windows (MSYS spawn + interpreter probe; setting
  `HALUGRAPH_PYTHON` saves ~0.4 s). cmd.exe asks “Terminate batch job (Y/N)?” after Ctrl+C in the `.cmd`
  launchers (inherent to batch files).
- On POSIX the preview listener still follows symlinks inside a build folder (unchanged; whatever writes
  the build already runs code on the machine). Remote (SMB) clients are not rejected by the pipe (they face
  the same access rules).
- `net::ERR_NO_BUFFER_SPACE` (a starved Windows machine) failed one e2e test in five full Windows runs; the
  fixture now names such environment failures.

### M3 — node attachments

Any node can now carry files. **Reference** attachments show the agent what the artist means (a layout
sketch, a screenshot of an app they like, a mood board, an example sound); **embedded** attachments ship
inside the generated app (the sample a `media/audio` node plays, the picture of a `media/image` node, a CSV,
a font). Spec §12 describes it as implemented, with the deviations from the plan; the contract changes are
marked *(M3)* throughout `docs/spec.md`. Test status at the end of M3 (fresh runs): typecheck clean (repo + templates);
vitest 205 files, 6327 passed + 1 skipped; python 244; Playwright 195/195 (33 spec files, `--workers=3`).

**Shared model (`src/shared`)**
- `attachments.ts` (+ internal `attachmentRules.ts`): content-addressed asset names
  (`assets/<sha256[0:16]>-<name>`, `sanitizeAssetName` keeps any script, caps at 80 characters and 200
  bytes, is idempotent), a strict `isAssetPath`, `attachmentKind` (sketches, MIDI as a plain file),
  `acceptsMime` / `defaultAttachmentRole`, `suggestAttachmentName` (numbering before the extension:
  `shot 2.png`), the ops `addAttachments` / `updateAttachment` / `removeAttachment` / `moveAttachment`,
  `nodeTypeForMime` (the node a dropped file creates: most specific pattern, a catch-all never claims a
  drop), `referencedAssets` / `unusedAssets` / `looseAssetKey`.
- Graph YAML key `attachments` (after `outputs`; items `file, name, role, mime, description`) and the node
  type hint `attachments: {accepts, role, hint}`, both round-trip and coerce like the reader. Names are
  unique by the runtime's key (trimmed, NFC, ignoring case).
- Validator codes `invalid-attachment-path`, `duplicate-attachment-name`, `missing-attachment`,
  `attachment-role-mismatch`, `unused-asset`; YAML codes `yaml-invalid-attachments`,
  `yaml-invalid-attachment`, `yaml-invalid-attachment-role`, `yaml-invalid-attachment-hint`. Attachment
  diagnostics carry the new `Diagnostic.attachment` (the name).
- Copy / paste, duplicate and extract to subgraph carry attachments; the invariants suite runs 31 op kinds.
  The resolver lists attachments with size, dimensions and duration and leaves out invalid paths.

**Server (`src/server`)**
- `PUT /api/assets?name=` streams raw uploads (the one non-JSON mutation; CORS-safelisted content types →
  415) into `agents/tmp/`, hashes and sniffs them (`assetSniff.ts`: images, SVG / HTML / XML, PDF, fonts,
  archives, audio and video with pixel size and duration) and stores them content-addressed and
  deduplicated. 50 MB limit per file (`--max-attachment-mb`, `HALUGRAPH_MAX_ATTACHMENT_MB`,
  `ProjectInfo.maxAttachmentBytes`) → 413; a full disk → 507; stale temp files of dead servers are swept.
- `GET /api/assets` (with `referencedBy`), `GET|HEAD /api/assets/<file>` served inert: `nosniff`, a CSP
  sandbox for everything except raster images, audio, video and fonts, ETag, immutable caching, Range.
- `POST /api/assets/cleanup` removes unused files in one commit of exactly those paths; a used file → 409
  `is still used`, one a broken graph file mentions → 409 `may still be used`.
- Saves commit the attachment files the saved graphs reference and leave unreferenced uploads untracked;
  compile snapshots copy the referenced files to `input/assets/`; the watcher follows `assets/`; the compile
  instructions explain references and embeds; `ServerState.assets` / `AllResponse.assets` are live.

**Web UI (`src/ui`)**
- Inspector → **Attachments**: thumbnails, waveforms, rename, Reference / Embed, descriptions, reorder
  (Alt+↑/↓), replace, download, remove; add by picker, drop, Ctrl+V, **Record audio**, **Take photo** and
  **Sketch…**; upload progress with cancel; files over the limit refused before uploading; a warning above
  10 MB.
- **Sketch pad**: pen with stylus pressure and smoothing, marker, eraser (whole strokes or rub out), line,
  arrow, rectangle, ellipse, text, select / move / recolour, 8 colours + any colour, undo / redo, five paper
  sizes, white / dark / transparent paper, a background to trace (paste, drop, the node's pictures). Saved
  as `<name>.sketch.png` — a PNG the agent can see — with the editable strokes in an iTXt chunk, so **Edit
  sketch** reopens them; **Draw over it…** turns any picture into a new sketch. Keys work on any keyboard
  layout; Ctrl+S / Ctrl+Enter save the sketch; the pad is a modal key scope (F5 / Ctrl+S never reach the
  project or the browser); it stays smooth with thousands of strokes.
- **Viewer**: zoomable lightbox, audio with waveform, video, PDF (with Open in new tab / Download), CSV
  table, JSON, text; ←/→ through a node's attachments; Replace file… for a missing one.
- **Canvas**: paperclip badge with a count, a thumbnail of the first image or sketch (toggle *Show
  attachment thumbnails*), inline play buttons (one sound at a time across the app), comment stickies
  showing their screenshot; drop files on a node to attach them or on empty canvas to create matching
  nodes; Ctrl+V pastes a screenshot into the selected node or as a sticky; node menu items for attaching,
  sketching, recording, photos, opening and drawing over attachments.
- Problems: **Open** on attachment problems, **Clean up…** on unused files. File → **Clean up unused
  attachments…**. A window-level guard keeps a file dropped outside every target from replacing the app.
- Store: `assets`, `noteAssets`, `forgetAssets`, `beginAssetGesture`, `isPendingAsset`; events
  `openAttachment`, `openSketch`; `workbench.onEditorOpened`; modal key scopes in the keybindings.

**Project template & agent**
- hlg-runtime **2.1.0** (additive): `ctx.attachment(name)` / `ctx.attachments`, `NodeAttachment`, meta read
  from own properties only.
- `process/compile.md`: open every reference picture, sketch and PDF with the Read tool (and record it in
  plan.md's Attachments table), ask about decisive undescribed sounds, copy embeds to
  `app/public/assets/<nodeId>/`, sweep stale embeds, check them in the build; `review.md` rows for every
  attachment code and `undescribed-attachment`.
- Eight node types carry an attachment hint (media/audio|image|video, data/file|csv|json, graphics/shader
  embed; output reference). `.claude/settings.json` keeps `assets/` read-only for the agent.
- New example `graphs/examples/sketch-to-app.yml`: a hand-drawn layout sketch (reference) and a chime
  (embed), generated deterministically by `templates/example-assets.ts`; `assets/README.md` explains the
  folder to artists.

**Tests**
- New e2e specs: `attachments`, `attachments-capture` (fake media devices), `attachments-flows`,
  `attachments-finish`, `attachments-journey` (the whole attachments journey with the real mouse and
  keyboard, a fake agent shipping the WAV and the Preview playing it), `graph-attachments`,
  `server-assets` (upload and serving security in real Chromium), `sketch`, `sketch-keys`, `sketch-tools`
  (an independent PNG decoder, CDP pen pressure).
- `templates/compile-procedure.test.ts` compiles the real example with the documented commands (the embed
  ships byte for byte, the sketch never; a replaced embed is swept).

**Notable fixes from reviews and integration**
- Data loss: Clean up deleted files that a graph file with YAML errors attaches, files referenced in
  another Unicode form or letter case, and files an unsaved edit attached again while the dialog was open;
  a save could commit an upload that landed during it (now a deterministic barrier in the test too).
- Security: the resolver passed `../../` attachment paths to the agent; hand-edited names could forge
  message lines; hlg-runtime read attachment meta through the prototype chain; asset error answers were
  cacheable with the asset's type; a crafted sketch file hung the tab (a stroke id of 1e20) or threw
  outside the PNG error type.
- Drops: plain text and Office / zip files became CSV parsers or shipped embeds (now reference comments);
  MIDI became an unplayable `media/audio` embed; fonts and 3D models go to `data/file`, which accepts any
  file last (`*/*`) without claiming drops.
- Sketch pad: global keys leaked from its popups and margin (Ctrl+S saved the project, F5 could reload the
  page); focus slipped behind the pad while it opened; keys did nothing on non-Latin layouts; Esc
  mid-stroke lost the stroke; "Draw over" replaced the picture instead of adding a sketch; focus fell to
  `<body>` after saving (Ctrl+Z did nothing).
- UI: a file dropped outside a target navigated away from the app (dockview cancels drags without taking
  them); one-sound-at-a-time did not cover the viewer and the recorder; Problems flashed `unused-asset`
  during uploads and contradicted Clean up during unsaved edits; Enter / Space on node buttons ran canvas
  commands; pasting a screenshot with several nodes selected pasted stale nodes; opening an already-open
  graph lost the keyboard; durations under a second read `0:00`; a missing sound still showed a play
  button.
- Server: a large streamed upload over the limit hung instead of answering 413; short writes and full
  disks; stale upload temp files; `maxAttachmentBytes` was never sent.

**Known gaps carried into M4+**
- A PDF under the CSP sandbox may render blank in Chromium's frame (Open in new tab / Download offered;
  headed Chrome not verified). MP3 durations without a Xing / VBRI header are estimates; a MIME type known
  only from the declared type reads as `application/octet-stream` after a restart.
- The UI's `unused-asset` still lists a file only a graph file with YAML errors mentions (the server
  refuses to delete it). An NFD reference to an NFC file is `missing-attachment` on Linux. No validator
  check for malformed `accepts` patterns (a proposed `node-type-invalid-accepts`).
- A clean-up in one tab racing an upload of the same bytes in another can leave a missing attachment.
- No mouse drag-to-reorder of attachments; no zoom / pan in the sketch pad; the Problems row buttons are
  mouse-only.
- The agent-side procedure (Read tool on references, `ask` for undescribed sounds) was run by hand with
  the documented commands, not by an autonomous Claude Code session. Not verified on macOS / Windows.

### M2 — web UI

The whole web UI is built on the M1 foundation: artists can patch, describe, save, compile and preview
without leaving the browser. Generated apps are TypeScript, and previews run on their own origin. The
contract changes are recorded in `docs/spec.md` (marked *(M2)*). Test status at the end of M2 (fresh
runs, including the seeded-compiles addendum): typecheck clean; vitest 174 files, 5243 passed + 1 skipped;
python 244; Playwright 143/143.

**Graph editor (`src/ui/editors/graph`)**
- @xyflow/react canvas controlled from the store: node looks for every special type, problem badges,
  port tooltips, wires coloured like their source, shared node type icons and colours.
- Every §7.3 gesture: right-click vs right-drag (4 px), middle / right-drag pan (also from nodes and wires),
  new wires, wire-end re-assign, Shift / right-drag bulk rewire with ghost wires, quick-add on double-click
  and on a dropped wire (auto-wired), Library / Explorer drops with a drop frame, context menus (also from
  the Menu key / Shift+F10), canvas keys incl. Alt+arrows to walk between nodes.
- Toolbar (undo / redo, add, fit, tidy up, snap, minimap, Source view in CodeMirror, Compile this graph),
  clipboard as YAML, Ctrl+G extract as one undo step, selection that follows renames through undo / redo.
- **Custom ports** (spec §7.3): a `+` after the last port of each side — click to add and name a port, or
  drop a new wire, a wire end or a bulk rewire on it for a named, described and wired port (one undo step
  each; subgraph nodes mirror the port into the called graph in the same step). Dashed ring, description
  tooltip, port menu (Edit name & description…, Add to node type defaults). Resolved graphs mark them
  `custom: true`.
- First open of a graph: fit, but never below zoom 0.6 (wide graphs open at their left edge); nodes added
  without a drop point land in view; Fit view keeps clear of the minimap.

**Inspector** — node / multi-selection / graph views: action editor with Write / Preview and counts, live id
check with a one-click fix, label, ports editor (defined and custom groups, descriptions, wire chips,
reorder), freeform fields, subgraph target with New graph… and Sync ports, graph port names, notes,
“What this node type does”, Ask the agent; align / extract / delete for selections; description, main
graph, Compile this graph and top problems for the graph; Enter / F2 / Esc keyboard loop with the canvas.

**Panels**
- Explorer: graph and node type trees with folders, inline create / rename, drag to move (also folders),
  context menus, reveal usages, problem counts, New app graph.
- Library: ranked search, categories, Recent, hover cards, right-click menu, drag or Enter to add.
- Problems: grouped keyboard tree, filters, navigation, dismiss / clear, Ask agent to fix.
- Agent: presence, connect card, statuses, open questions, a timeline with answered dialogs, a composer
  with quick prompts.
- Preview: build selector, device presets, auto-reload, building banner, copy / open URL.
- Compiles: states, progress, live durations, filters, Preview / open / Cancel / copy folder.
- History: commits by day with HEAD marker and copyable sha. Welcome: editable project name and
  description, quick actions, how-it-works, examples gallery, recent compiles.
- Node type editor: form with a live node preview, CodeMirror markdown fields, default ports, usages, Add
  to graph, a YAML tab with inline diagnostics (repairs broken files), per-type undo.
- Docs panel: the bundled user guide (13 pages in `docs/user`) with search, anchors, back / forward and a
  generated Node reference. Keyboard shortcuts dialog (Ctrl+/): searchable, every command, key and gesture.
- Interactive tutorial (13 steps) in a scratch graph `tutorial`, with a non-blocking spotlight card,
  “Do it for me”, resume after reload and a first-visit invitation.
- Store: `updateGraphs` (one undo step over several graphs), `extractGraph`, `markForRewrite`,
  `onBeforeSave` / `flushPendingEdits` (Ctrl+S while typing saves what is on screen), case-insensitive name
  checks everywhere. Commands: File → New app graph…; F5 always compiles the main graph, “Compile this
  graph” buttons compile theirs (`compileGraph`).

**Server (`src/server`)**
- Security: previews are served from their own origin, a second port of the same server
  (`--preview-port` / `HALUGRAPH_PREVIEW_PORT`; default the first free port after `--port`; 5th startup
  line `halugraph: previews on <url>`). The API origin redirects `/preview/*` there (keeping the host name)
  and refuses requests and WebSocket upgrades from it; Fetch Metadata blocks no-cors requests from other
  origins; `Cross-Origin-Resource-Policy: same-origin`; the UI cannot be framed by other origins.
- `/preview/latest/` serves the last succeeded build directly, so it never 404s while `build/latest` is
  swapped.
- API writes (`PUT` / `DELETE` of graphs and node types) reach the UI as exactly one `files` message.
- Case-only name collisions (also folders) → 409; `POST /api/compile` with an empty graph compiles main; a
  partial `hlg` in a save is merged into `.hlg`; typed additive responses in `api.ts`.
- Stale-instance probes only contact this machine; deep UI paths redirect to `/`.
- `--poll` / `--no-poll` / `HALUGRAPH_POLL` force watcher polling.
- Presence: only an agent that said `hello` (or waits) counts; a user's own `ping` / `graphs` in a terminal
  no longer shows the agent as working.
- The compile event tells the agent to type-check with tsc before building.

**Project template & client**
- The generated app is TypeScript: strict `tsconfig.json`, typed `hlg-runtime.ts` 2.0.0 (typed ports,
  `ctx.listen` infers events of any Web API target), a type-check step (compile.md Step 8) with a table of
  real tsc / Vite errors, TS conventions (compile.md §4.4), the hello-button reference compile in `.ts`.
- `halugraph-client ping --wait S` waits for halugraph to come up (AGENTS.md uses it instead of `sleep`);
  AGENTS.md no longer makes the agent read the 38 KB client reference at startup.
- Example graphs re-laid out so no nodes overlap; template docs describe previews on their own origin.
- Custom ports: AGENTS.md / compile.md / node-authoring.md say how to implement and when to promote them.

**Tests & tooling**
- `scripts/screenshots.mjs`: visual QA of every panel, state and tutorial step in dark and light against
  a real server.
- `cpuMs` (best-of-N thread CPU time) for performance budgets, so they hold on a loaded machine.
- Servers started by tests stop by themselves (and remove their temp project) when the runner dies, even
  by SIGKILL (`e2e/parent-watch.mjs`, `src/server/testSpawn.ts`).
- `PW_OUTPUT_DIR` / `--output` for parallel Playwright runs; the `hlg` fixture dismisses the tutorial
  invitation (opt out with `test.use({ tutorialInvitation: true })`); `e2e/harness.spec.ts`.
- New e2e specs for every panel, plus `journey.spec.ts` (the whole artist journey with the real mouse and
  keyboard) and `tutorial-real.spec.ts` (all 13 tutorial steps at desktop and laptop size).
- `@codemirror/language`, `@codemirror/lint` and `@lezer/highlight` are direct dependencies.

**Notable fixes from reviews and integration**
- Server: a generated app could still send no-cors requests to the API; the UI could be framed
  (clickjacking); echo suppression swallowed real external reverts and deletes, and reported phantom
  changes for the server's own in-flight writes; Ctrl+C right after `listening on` killed the server
  without cleanup; `halugraph init` in an existing repository swept the user's pending work into its commit;
  case-only renames dropped out of git under `core.ignorecase` (macOS / Windows); a busy main port could
  take the explicit preview port.
- Canvas: a drag with a pause was two undo steps; dragging many nodes re-rendered every node body; Shift+drag
  bulk rewire added the node to the selection; ports under a raised wire could not be wired; nodes added on
  small canvases landed off-screen or under the minimap; the first click after a port menu was ignored; a
  drop on `+` that revived a dangling link did nothing; the `+` handles made wire drags on big graphs ~40%
  slower (now dimmed through colours, not opacity).
- Inspector / node type editor: colour keywords like `tomato` crashed them (and raw colours could inject
  CSS); broken YAML files could not be repaired; built-in types could be deleted from the editor.
- Panels: the Agent timeline stopped following at the 500-line log cap; Preview reloaded the app on device
  switches and whenever its tab was hidden; toasts covered the tutorial card and the Compiles row actions;
  light-theme status colours were below WCAG AA; sticky headers hid the active row during keyboard
  navigation.
- Tests: wall-clock performance budgets flaked under load; a leaked add-node timer crossed UI tests;
  orphaned e2e servers outlived their runner.

**Addendum — seeded compile folders and deleting compiles** (spec §5.6 “Seeded compile folders”)
- A new compile starts from the previous successful compile's app: the server copies its `app/` — sources,
  config, lockfiles, `node_modules` and the Vite / TypeScript caches, not `dist/`, logs or temp files — into
  the new compile's `app/` in the background (`src/server/seedCopy.ts`). It clones copy-on-write where the
  file system supports it, never hard-links, and recreates symlinks as symlinks without following them.
  `POST /api/compile` still answers at once; the record carries `preparingFrom` and the status bar says
  *Preparing <id> from <previous>…*; the agent's `compile` event is queued after the copy, with
  `seededFrom`. Cancel during the copy, a failed copy (a `seed-copy-failed` warning, the compile goes on
  unseeded), shutdown during the copy and the restart after it are handled.
- `previous` is now the latest successful compile of the **same graph** (else of any graph), and “latest”
  means *finished last* everywhere, like `/preview/latest/` (M1's `previous` was the newest request).
- `process/compile.md` Steps 6–7: a seeded app is updated in place — keep the reused modules, delete stale
  modules and wiring files with a documented `node -e` one-liner, re-copy the template files only when
  `HLG_RUNTIME_VERSION` changed. `templates/compile-procedure.test.ts` runs these commands verbatim on an app
  seeded by the real copy code.
- `DELETE /api/compiles/<id>` and, in the Compiles panel, **Delete compile** (per row) and **Delete old
  compiles…** (keeps the newest N successful builds, default 5). The latest build, active compiles, a
  compile being copied and the compile an active compile builds on are refused with a reason.
- Contract (additive): `CompileEvent.seededFrom`, `CompileRecord.seededFrom`, `CompileRecord.preparingFrom`,
  `CompileDeleteResponse`; diagnostic code `seed-copy-failed` (Appendix A.3).
- Review fixes: a delete could race a new compile's seed choice or an agent resuming an interrupted
  compile; the compile an active compile builds on could be deleted (also by “Delete old compiles…”); a
  request in flight during shutdown still started its copy; a top-level `dist` symlink was copied; the copy
  of a 100k-file folder stalled the event loop for 0.7 s and used +340 MB (now a bounded worker pool:
  under 2 ms, +5 MB, about twice as fast); an undeletable leftover folder stopped the server from
  starting; the toolbar read “Delete oldcompiles…”.
- Docs and tests: the client reference now says that `graph --resolved` marks custom ports with
  `"custom": true`; e2e specs no longer dismiss the tutorial invitation themselves (the fixture does).
- Test status after the addendum (fresh runs): typecheck clean; vitest 174 files, 5242 passed + 1 skipped; python 244;
  Playwright 143/143 (23 spec files, `--workers=3`).

**Known gaps carried into M3+**
- Other subgraph nodes calling the same graph are not synced when one of them gets a `+` port (they show
  the mismatch warning with Sync ports). “Add to node type defaults” is not a graph undo step.
- Wire drags on very large graphs (200 nodes at fit zoom) are slow inside xyflow (~45 ms per move).
- The `+` handle and ports have no Tab stop (keyboard: node / port menus). Ports reorder by buttons only.
- With `--host 0.0.0.0` `previewBaseUrl` names 127.0.0.1 (the UI swaps in its own host); all builds of a
  project share one preview origin.
- The Explorer has single selection only; Problems, Compiles and Explorer are not virtualized.
- Old compiles are deleted only by hand (Compiles panel), and the bulk delete does not show the disk
  space it frees. Seed copies are only tested on ext4 / WSL2 (copy-on-write never actually ran; btrfs,
  XFS, APFS untested), and the stale-module one-liner and symlink creation were not run on Windows. The
  *Preparing…* row has no e2e test (it needs a deliberately slow copy).
- Not verified on macOS / Windows (Windows is M4) or with a real Claude Code session running the
  TypeScript compile procedure end to end.

### M1 — headless core + UI foundation

Everything below the graph editor works end to end: a project can be created, served, edited through the
API, saved into git and compiled by an agent speaking the protocol. The contract changes are recorded in
`docs/spec.md` (§2–§7, Appendix A). Test status at the end of M1: 2861 vitest + 217 python + 5 Playwright
tests green; typecheck clean.

**Shared model library (`src/shared`)**
- YAML parse/serialize for graphs, node types and `.hlg` that never throws (diagnostics with line/column),
  keeps unknown keys at graph, node and port level (`Port.extra`, `PortSpec.extra`), keeps scalars' exact
  source text and round-trips (`parse(serialize(x))` deep-equals `x`).
- Deterministic, canonical output: fixed key order, `|` blocks for multi-line text, and double quotes for
  strings a YAML 1.1 reader (PyYAML) would misread (`yes`, `y`, `0x10`, dates …).
- Canonical links: `#index` whenever a port name would not resolve back to the same port; port names are
  trimmed; `__proto__` is reserved as a name segment and node id.
- Immutable graph operations that keep links symmetric and canonical and return the same reference on a
  no-op: bulk rewire, reconnect, port editing with re-indexing, copy/paste with fresh ids, extract to
  subgraph (graph-input/graph-output/output stay in the parent), rename helpers.
- Dangling links left by hand edits become real wires as soon as their node or port appears.
- `coerce*` functions as the JSON boundary for request bodies, clipboard payloads and agent output.
- Validator with deterministic diagnostic ids (25 codes) and a resolver that inlines definitions for the agent.
- About 770 tests, including seeded random-op invariant suites cross-checked against the validator and
  a fuzzed JSON boundary.

**Server core (`src/server`)**
- Paths, atomic file writes, template seeding and `init`, including a git policy for nested repositories:
  no nested `git init`, and a project's own repository when a parent repository ignores it.
- `.gitignore` rules are topped up when the folder already had one; re-running init never commits pending changes.
- Git via `execFile` only. Add/commit/log are scoped to the project folder when it is nested; the
  halugraph identity is used only for the missing half of the user's identity; retries on `index.lock`.
- `ProjectStore`: validated all-or-nothing saves with default commit messages, echo bookkeeping, and the
  server diagnostics `invalid-file-name`, `duplicate-file`, `missing-hlg` and `read-error`.
- File watcher: echo suppression plus an 80 ms re-check; polling on network / VM mounts (WSL2 `/mnt/c`, NFS, SMB).
- Instance detection, the registry, and the 100-byte socket-path rule.
- `CompileManager`: snapshots, a state machine with 409s and idempotent `done`, restart recovery
  ("interrupted"), and a race-free `build/latest` copy.

**Server layer**
- Agent bridge: FIFO queue and waiters, requeue on dead connections, presence, statuses, notifications,
  log, agent diagnostics and dialogs.
- Imperative event instructions.
- Transport security: 415 for non-JSON mutations; 403 for a foreign Origin or Host (DNS-rebinding guard);
  10 MB body limit; `--allow-origin`.
- Every §5.4 route, plus `GET /api/dialogs`.
- Compile routes: a derived `compile` status; cancel withdraws a still-queued compile event; a warning
  when no agent is connected.
- `/preview/<id>/` static serving; the UI with SPA fallback.
- WebSocket hub: state on connect and coalesced broadcasts.
- `startServer`: start lock, port retry, unix socket (0600), and a graceful close in under 3 s.
- CLI: `halugraph [path]`, `init`, `list [--json]` and `stop`; bare `help` / `version`; exit codes
  0/1/3; duplicate-signal handling; browser opening, including WSL.
- `bin/halugraph.js` launcher.
- `scripts/build.mjs`: self-contained server bundle, runs without `node_modules`.
- `scripts/dev.mjs` and `scripts/make-wip.mjs`.

**Python agent client (`templates/project/tools/cmd/halugraph-client`)**
- Stdlib-only python ≥ 3.8 client implementing every command of spec §6.1: root discovery, unix socket
  with TCP fallback, pretty JSON output, `{error, hint}` errors, and exit codes 0/1/2/3 (130 on Ctrl+C).
- `ask` returns `answered`, `cancelled` or `pending`; `ping` reports the transport.
- Trust rules: `util/instance.json` must name this project, and the TCP fallback only connects to this machine.
- Limits: `--timeout` capped at 3600; bodies over 10 MB refused before sending.
- Non-UTF-8 arguments handled; unexpected failures still print JSON.
- Agent reference doc `tools/doc/halugraph-client.md`.
- 217 python tests (`client/tests`), including `test_spec.py`, which enforces the spec §6.1 table.
- Real-server tests: `client/tests/client-server.test.ts` and `client/client.integration.test.ts`.

**Project template (`templates/project`)**
- The compiler agent's manual (`AGENTS.md`): the endless `wait` loop, an event table, the ask/answer
  flow and recovery rules.
- Procedures `process/compile.md`, `review.md` and `node-authoring.md`, with commands verified word for word by a test.
- `.claude/settings.json` with pre-approved permissions, and deny rules for compile snapshots.
- The `hlg-runtime` dataflow runtime and the vite-app template, including a reference compile of
  `examples/hello-button`. It is JavaScript in M1; the switch to TypeScript per spec §8 is under way.
- 75 node types (69 library + 6 special), each with an icon and category colours.
- `main.yml` plus 7 example graphs, all in canonical form; they validate with zero errors and one
  documented warning.
- `templates/seed.test.ts` seeds the template like `init` and checks it against `src/shared` and against
  the tables in `docs/spec.md` itself.

**UI foundation (`src/ui`)**
- VS Code-like workbench: a dockview layout with persistence and reset; a menu bar and a status bar with
  a busy indicator, problem counts, git head and preview link; dark and light themes.
- zustand store:
  - dirty tracking by deep compare, per-graph undo/redo with coalescing;
  - save and compile, WebSocket sync with resync after any gap;
  - conflict handling (Reload / Keep mine; Overwrite / Cancel before save/compile);
  - debounced validation including YAML diagnostics.
- Typed REST and WebSocket clients.
- Command registry with palette, quick open and one global key listener. Shortcuts are input-safe and
  handle keyboard layouts (letters by `event.key`).
- Markdown dialogs for agent questions with Later / Esc, toasts and a notification bell (accessible roles).
- Typed UI event bus, including `addNode` / `focusInspector` for the M2 panels.
- Panels, editors and tutorial are placeholders with fixed export names and `data-tour` roots.

**Tests & tooling**
- vitest projects `node` and `ui`; `npm run typecheck` also checks `templates/tsconfig.json`; `client/`
  is included in the root tsconfig.
- Playwright global setup builds the UI once per run. The `hlg` fixture starts one temp project and server
  per test and never leaks.
- `e2e/smoke.spec.ts` and `e2e/compile-loop.spec.ts`: the compile loop in the browser with a scripted
  fake agent, plus cancel.
- The first wip build: `wip/20260928-221128/`.

**Notable fixes from the adversarial reviews**
- Shared: one-sided or non-canonical links when dangling links came alive; serializers crashing on
  mistyped JSON; extract-to-subgraph reordering fan-in; O(n²) paste (283 ms → 14 ms); `__proto__` names.
- Server core:
  - saves failed during a merge (`commit -- .`);
  - projects inside an ignoring parent repository could never commit;
  - a missing `.gitignore` top-up;
  - re-init swept pending changes into a commit;
  - cancel/done races around `build/latest`;
  - `ENAMETOOLONG` temp names;
  - WSL `/mnt` edits never seen.
- Server layer:
  - the watcher lost an external edit made within 50 ms of a server write;
  - a stopped server lingered for 10 s;
  - Ctrl+C under `npm run dev` force-exited without cleanup;
  - the unix-socket check failed open;
  - `--open` did nothing on WSL without `wslview`;
  - the e2e harness leaked servers;
  - `halugraph help` created a folder called `help`.
- Client:
  - a foreign or committed `instance.json` could route the agent to another (even remote) server;
  - `--compile ""` cleared all problems;
  - crashes on non-UTF-8 arguments, huge timeouts and closed stdio.
- Templates:
  - audio never unlocked on touch devices;
  - page theming set the wrong variable;
  - a fragile `cd` in the build step;
  - no identifier rules for generated code;
  - "exit 2: do not retry" would have ended the agent's loop.
- UI:
  - a malformed `/api/all` hung the loading bar;
  - save/compile silently overwrote docs changed on disk;
  - missed file events before the first WebSocket open;
  - Ctrl+Z on QWERTZ matched Ctrl+Y;
  - focus stolen after quick open;
  - no-op edits created undo steps;
  - several accessibility gaps.

**Known gaps carried into M2+** (the first two were closed in M2)
- Graph editor, inspector and panels, node type editor, tutorial and in-app docs are placeholders.
- Previews are served from the same origin as the API.
- Old compile folders are never pruned.
- Not verified on macOS / Windows (Windows is planned for M4) or with a real Claude Code session end to end.

### M0 — scaffold & contracts
- Toolchain: Node 22, TypeScript 7, Vite 8, React 19, MUI 9, dockview-react 8, @xyflow/react 12, zustand 5, vitest 5, Playwright 1.63.
- Binding spec (`docs/spec.md`), shared types (`src/shared/types.ts`) and API contract (`src/shared/api.ts`).
- Repo docs: README, AGENTS, PROCESS, architecture.
