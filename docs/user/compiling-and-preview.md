# Compiling and preview

A **compile** turns one graph into a web app. halugraph prepares it and keeps records; the agent
does the actual work; the **Preview** shows the result.

## What happens when you press Compile

```
 F5
  │
  ▼
 save ──────────────▶ one git commit of everything unsaved
  │
  ▼
 snapshot ──────────▶ agents/compiles/<id>/input/
  │
  ▼
 prepare ───────────▶ the previous app (with its libraries) is copied into agents/compiles/<id>/app/
  │
  ▼
 queued ────────────▶ status bar: "Waiting for agent…"
  │
  ▼
 agent: start ▶ review ▶ plan ▶ generate ▶ type-check + build
  │                │
  │                ├──▶ problems ───▶ Problems panel
  │                └──▶ questions ──▶ dialogs
  ▼
 done ──────────────▶ build/<id>/ is copied to build/latest/ ──▶ the Preview reloads
```

1. **Save.** If anything is unsaved, halugraph saves (and commits) first.
2. **Snapshot.** It copies `.hlg`, `graphs/` and `nodes/` into `agents/compiles/<id>/input/`, plus
   the [attached files](attachments.md) the graph uses (`input/assets/`). The agent compiles exactly
   this snapshot, so you can keep patching while it works. The **id** is the
   time you pressed Compile: `20260928-181500` (with `-2`, `-3` for several in the same second).
   The compile is recorded in `agents/compiles/<id>/compile.json`.
3. **Prepare.** If an earlier compile succeeded, halugraph copies its app — the code, the settings
   and the installed libraries (`node_modules`), but not its old build output — into the new
   compile's `app/` folder, so the agent can start from it. It takes the last successful compile of
   the same graph, else the build the Preview shows as *latest*. While it copies, the status bar says
   *Preparing 20260928-181500 from 20260928-175900…*; you can keep working (or cancel). On disks that
   support it (APFS on a Mac, btrfs, XFS, ReFS) the copy takes almost no extra space.
4. **Queue.** halugraph checks the snapshot (the same checks as the Problems panel) and queues a
   *compile* event for the agent. The status bar says *Waiting for agent…* until the agent picks it
   up.
5. **The agent compiles** (the steps are in `process/compile.md` in your project):
   * reviews the graph and reports problems (see [The AI agent](agent.md#problems));
   * writes `plan.md` — its reading of your app, one line per node, its assumptions;
   * keeps the code of unchanged nodes from the previous compile and removes the code of nodes you
     deleted;
   * writes the app — **one TypeScript module per node**; on a big or heavy compile it may first ask
     whether to split the work across **subagents** ([Splitting a big compile](agent.md#questions-and-dialogs));
   * type-checks and builds it with Vite, fixes errors, and checks the result;
   * finishes with a summary ("Built synth: 9 nodes (7 reused), 2 assumptions — see plan.md").

   Follow it in the **Agent** panel: after every step the agent posts a short update in plain words,
   shown under the compile ([Compile cards](agent.md#the-agent-panel)).
6. **Done.** halugraph copies the build to `agents/compiles/build/latest/`, notifies you
   ("Build … ready") and the Preview reloads.

**Which graph?** `F5` and the Compile button build the **main** graph. **Run → Compile active graph**
and the **Compile this graph** button in a graph's toolbar build the graph you are looking at (it
needs an App node).

## Where everything goes

```
agents/compiles/
  <id>/
    input/                    the snapshot the agent compiles — read-only
      .hlg  graphs/…  nodes/…  assets/… (the attached files the graph uses)
    compile.json              the record: graph, state, times, summary, git commit
    plan.md                   the agent's plan: reading, node → module map, assumptions, questions
    app/                      the generated app: a Vite + TypeScript project
                              (it starts as a copy of the previous compile's app)
      index.html  vite.config.ts  tsconfig.json  package.json
      src/main.ts                   starts the graph and mounts the page
      src/hlg-runtime.ts            the small dataflow runtime every app shares
      src/style.css                 the look (colours, fonts, layout)
      src/graphs/<graph>.ts         the wiring of each graph (subgraphs too)
      src/nodes/<graph>/<id>.ts     ONE MODULE PER NODE — the "source code" of that node
      public/assets/<id>/…          the files embedded in node <id> (attachments), shipped as they are
      public/icon.svg               the app's icon
      public/og-image.png           the link-preview picture (where it can be taken; see below)
      public/apple-touch-icon.png   the icon for phones' home screens (with the picture)
      public/manifest.webmanifest   the installable app's name, colours and icons (icon-192.png …, see below)
    build.log                 what the build printed
  build/
    <id>/                     the built app of that compile (index.html + assets)
    latest/                   a copy of the build that succeeded last
  node_modules/               the shared build tools (Vite, TypeScript, libraries), installed once
  package.json
```

Everything in `agents/compiles/<id>/` is kept: you can always look at the exact graph that was
compiled, what the agent understood and the code it wrote. `app/src/nodes/main/slider1.ts` is the
code for the node `slider1` of the graph `main` — a good place to see how your action was read. The
built apps and the tools (`build/`, `node_modules/`) are not committed to git; the rest is, with your
next save.

The first compile of a project installs the build tools into `agents/compiles/node_modules/` with
npm (a minute or two; needs the internet). Apps that need a library (e.g. `three` for 3D) get it
installed there too — never loaded from the internet at runtime.

## Incremental compiles

Each compile reuses what it can from the previous successful one. A node's module is **reused** when nothing
that matters changed: its type, action, ports and wires, its attachments (a new file, name, role or
description), and its node type's definition. Moving nodes around or renaming a label does not
count. `plan.md` lists for every node whether it was
*reused*, *regenerated* or *new* — so a small change to a big graph compiles quickly.

Because the new compile starts from a copy of the previous app (see *Prepare* above), the agent only
rewrites the nodes that changed and deletes the code of nodes you removed; the libraries it installed
are already there, and the app keeps its look. When halugraph's app template itself changed (after an
update), the agent refreshes the template files too.

## Attachments in a compile

Files attached to the nodes ([Attachments](attachments.md)) travel with the compile:

* The snapshot has every attached file the compiled graph (and the subgraphs it uses) refers to, in
  `input/assets/` — later changes to your attachments never touch a running compile. A missing file is
  reported as a problem.
* **References** (sketches, screenshots, example sounds) are read by the agent and never shipped:
  `plan.md` says how it understood each one.
* **Embeds** are copied into the app, `app/public/assets/<node id>/`, and end up in the build next to
  its code; the node's code loads them by name. The Preview plays or shows them like any other part of
  the app, and a build copied elsewhere keeps them.
* A replaced sound or an edited sketch is a new file, so that node is regenerated; its old file leaves
  the app.

## The Compiles panel

One row per compile, newest first:

| state | meaning |
|---|---|
| **queued** | waiting for the agent (or *Preparing* — copying the previous app first) |
| **running** | the agent is working on it — progress text and bar |
| **succeeded** | built; *Preview* opens it |
| **failed** | the agent could not build it — its summary says why and what you can do |
| **cancelled** | you cancelled it — or a newer compile the agent requested replaced it (*replaced by compile …*, [below](#when-the-agent-compiles)) |

Actions: open the preview of that build, cancel a running or queued compile, copy the compile's folder
path (paste it into your file manager or terminal to look at the code), and delete a finished compile.

### Deleting old compiles

Every compile keeps its whole app, including its libraries, so compiles add up on your disk. The
Compiles panel can remove them:

* **Delete compile** (the bin on a row) removes one compile — its folder and its build — after asking.
* **Delete old compiles…** in the panel's toolbar keeps the newest 5 successful builds (change the
  number in the dialog) and deletes every other finished compile, failed and cancelled ones too. The
  dialog lists exactly what goes before anything is deleted.

Some compiles cannot be deleted right now: the build the Preview shows as *latest* (compile again
first), the compile a queued or running compile builds on (wait until that one has finished), and
compiles that are still queued or running (they have no bin — cancel them first). The bin is greyed out
and says why when you point at it. A deleted build that the Preview was showing switches it back to
*Latest build*.

## Cancelling

**Run → Cancel compile** (or the Compiles panel) cancels the running compile — or the newest queued
one. A queued compile is simply withdrawn; a running one gets a *cancel* event and the agent stops
right away. A cancelled compile never becomes `latest`.

If a compile seems stuck, look at the Agent panel: is the agent connected, is it waiting for your
answer to a question? See [Troubleshooting](troubleshooting.md#a-compile-seems-stuck).

## When the agent compiles

You can ask the agent to change something and compile it in one message — "add a reverb after the filter and
compile" ([Asking the agent to compile](agent.md#asking-the-agent-to-compile)). Its compile is like yours — the same
folders, the same steps from *Snapshot* on, the same Preview — with two differences:

* **Nothing is saved first.** The snapshot is the files on disk: your last save plus the agent's changes, which stay
  uncommitted until you save. A window with unsaved edits warns that the compile leaves them out and offers **Save
  and compile again**.
* **It is labelled.** The Compiles panel and the compile's card in the Agent panel show an **Agent** label; point at
  it for what the agent changed and which message asked for it. The toast that announced it has **Cancel compile**;
  later, cancel it like any other.

The agent compiles the main graph unless you name another graph with an App node. Its newer request replaces its own
earlier compile of that graph if the agent has not started it yet, and a compile you started with `F5` while it was
making the change: the replaced one ends as cancelled (*replaced by compile …*). A compile you started before you
sent your message is never replaced.

## When a compile fails

The agent fails a compile only when it cannot produce a working build — for example when the build
tools cannot be installed (offline), or when the graph contradicts itself in a way it cannot resolve.
You get an error notification with its summary, and details in the Problems panel. Fix what it says
and compile again. Problems that only needed an assumption do *not* fail the compile: they appear as
warnings and the app is built anyway.

## The Preview

The **Preview** panel shows your app in a frame, exactly as it would run in its own tab.

* The **URL bar** shows the full address of the build, e.g.
  `http://127.0.0.1:4748/preview/latest/`. Copy it, open it in a new tab (**Run → Open preview in new
  tab**), or reload it.
* The **build selector** switches between **Latest build** and any earlier successful compile
  (`/preview/<id>/`) — handy to compare versions. *Latest* is the build that finished last, the one
  `/preview/latest/` serves; a picked older build stays until you pick *Latest* again.
* The **device** button shows the app **Responsive** (filling the panel) or at the size of a
  **Phone** (390×844), **Tablet** (820×1180) or **Desktop** (1440×900), scaled down to fit. The choice
  is remembered. In the [phone layout](editor.md#on-a-phone) the app fills the screen, without this button and the URL bar.
* It **reloads by itself** when a compile succeeds, and keeps running when you switch to another tab
  of its panel group.
* **Turn it off** with the eye button in its toolbar (or **Run → Turn preview off / on**) when the app
  is open in another tab or window: the frame closes, so the app stops running in the panel — no sound
  playing twice, no second copy using the CPU or the microphone. *Preview is off* says which build it
  would show; **Turn on** loads that build fresh (the newest one, if new builds came in meanwhile — they
  do not reload anything while it is off). A running compile still shows its progress there. The choice
  is remembered in this browser for the project — every halugraph window of it starts that way when it
  (re)loads — and **Preview** on a build in the Compiles panel, or the hands-on tour's *Watch it build* step,
  turns it on again. Before the first build there is nothing to turn off: the button and the command
  wait for one.
* Before the first successful compile it explains how to get one.
* **The cheap test mode.** When the agent tests a build in a browser, it uses a small window (about
  640 × 360) and adds `?hlg-quality=low` to the address: shaders, 3D scenes, particles and video effects then
  render at about half resolution with fewer particles and a capped frame rate, so tests stay quick (on
  halugraph.com there is no graphics card). Add it to the address yourself to see that mode; without it — in
  the Preview, the shipped app and its link-preview picture — everything renders at full quality.

Previews are served on **their own port** — by default the next free one after halugraph's (4747 →
4748). That keeps generated apps apart from halugraph itself: an app (or a library it uses) can never
talk to your project's files. Old `…:4747/preview/…` links are redirected. Choose the port with
`--preview-port <n>`.

To try an app on your phone, start halugraph with `--host 0.0.0.0` and open the editor by your
computer's network address (`http://192.168.1.20:4747/`): the Preview's links then use that address
too. Camera, microphone and MIDI need a secure page, which such an address is not (see
[Troubleshooting](troubleshooting.md#camera-microphone-or-midi-do-not-work)).

### Sound, camera, microphone, MIDI

The preview frame allows autoplay, the microphone, the camera, MIDI, fullscreen and the clipboard.
Your browser still asks for permission the first time an app wants the microphone, camera or MIDI.
Browsers only start sound after a click or key press on the page, so apps that make sound show a
*click to start* overlay first.

## Trying the build elsewhere

A build is a plain static web app. `agents/compiles/build/<id>/` works from any static web server
(all its paths are relative), for example:

```bash
python3 -m http.server 8000 --directory agents/compiles/build/latest    # then open http://localhost:8000/
```

To experiment with the generated source, run the Vite dev server on a compile's app:

```bash
node agents/compiles/node_modules/vite/bin/vite.js agents/compiles/<id>/app
```

Changes you make by hand in `app/` are not safe: the next compile starts from a copy of the latest
successful app, and the agent rewrites the code of every node you changed in the graph. Put what you
want to keep into the actions or node types.

## Link previews, search engines and icons

When someone shares your app's link in a chat or on a social network, the preview card (title, a sentence,
a picture) comes from the build's `index.html`; so does what search engines read. The **App node** has the
agent write both on every compile: a description, Open Graph and Twitter card tags, structured data, an
icon (`icon.svg`), and the page's heading and description as plain HTML. That text is part of the page from
the start but hidden while the app runs, so nothing flickers when the app loads.

* **The picture**: where [Playwright](https://playwright.dev) is installed (on halugraph.com it is), the agent
  takes a 1200 × 630 screenshot of the built app (`og-image.png`) and a touch icon for phones, and looks at the
  screenshot before it ships. Without Playwright the card has no picture — the agent never installs anything
  for it, and never asks. A new screenshot is taken only when the page changed. **Your own picture**: attach
  it to the App node and switch its role to **embed** — it becomes the card's picture, as it is.
* **The address** the card points to: wire a text into the App node's `url` input, or name it in the App's
  action (the input wins; when they differ, the Problems panel says so). Without one, on halugraph.com the
  agent uses the address **Publish** puts the app at ([Publishing](cloud.md#publishing)), published yet or
  not; elsewhere the tags stay relative and the Problems panel says so once (info).
* **The sentence**: the `description` input, else the agent writes one from the App's action.

Projects made before this keep their files: copy `nodes/output.yaml`, `process/compile.md`, the
`process/templates/vite-app/` folder and `tools/cmd/halugraph-picture.mjs` (with
`tools/doc/halugraph-picture.md`) from a new project to get it (the agent then adds the no-flicker parts to
your app). Your existing App nodes keep their three inputs: add `url` and `description` with the
**+** on the node (or name the address in the App's action).

## Installing your app on a phone or computer

People can install an app made in a new project: it gets its own icon, opens in its own window without the
browser's bars, and leaves room for a phone's notch. A game or a full-screen artwork fills the screen. The name,
colours and icon come from the **App node**.

| where the app is opened | what works |
|---|---|
| its **published** address ([Publishing](cloud.md#publishing)), or your own web host with `https://` | the right place to install it. Chrome or Edge on a computer or Android: **Install** in the address bar or the browser's menu. iPhone and iPad: Safari's **Share → Add to Home Screen**. Safari on a Mac: **File → Add to Dock**. Firefox: on Android **Install** or **Add to Home screen** in its menu; on Windows the web apps button in the address bar (recent versions); on a Mac or Linux it cannot install web apps |
| the **preview** | good for a look, in its own tab (not in the Preview panel). Do not keep an app installed from there: on halugraph.com it opens only for you, while you are signed in; on your computer only while halugraph runs. At your computer's network address (`http://192.168…`) browsers do not offer to install |
| a project downloaded as **.zip** | the `.zip` holds the source, not the built app. Compile the project where you unpack it, and put the build ([Trying the build elsewhere](#trying-the-build-elsewhere)) on a web host with `https://`. Opening `index.html` as a file does not work |

* **It needs the internet.** An installed app loads from its address each time; halugraph makes no promise that it
  works offline. After you unpublish it, the installed app shows *Not found*.
* **Change it in plain words** in the App node's action: *"call it Bells on phones"*, *"a green icon with a white
  bell"*, *"landscape only"*, *"not installable"*.
* **Icons** in the sizes phones want are made from the app's `icon.svg` where Playwright is installed (on halugraph.com
  it is). Without it the app has only `icon.svg`: Chrome and Edge install it, an iPhone shows a picture of the page or
  a letter instead.

**The page does not zoom on phones**, neither by pinching nor by a double tap, so it feels like an app. Scrolling,
text fields and an app's own pinch (a map, a drawing) work, and zooming on a computer always does. To allow it, write
*"allow zoom"* in the App node's action. The agent allows it by itself for apps that are mainly for reading.

**What is tested:** halugraph's tests install-check a new app in Chromium, as a preview and published, and pinch it at
a phone's size. Installing it, the notch and the zoom have not been checked on real phones, nor in
Safari or Firefox.

**Projects made before this** keep their files, and their apps stay as they are. To get it, copy
`nodes/output.yaml`, `process/compile.md`, the `process/templates/vite-app/` folder, `tools/cmd/halugraph-picture.mjs`
and `tools/doc/halugraph-picture.md` from a new project, then tell the agent: *"Make my app installable and stop the
page from zooming on phones, as `process/templates/vite-app/README.md` describes."*
