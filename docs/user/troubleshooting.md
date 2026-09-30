# Troubleshooting

Something does not work? Find the symptom below. If nothing here helps, ask the agent in the Agent
panel — it can read your graph, the compile's `plan.md` and `build.log`.

## The agent does not connect

The agent chip stays grey and the Agent panel says *no agent*.

1. Is Claude Code running **in the project folder**? `pwd` in its terminal must print the folder
   that contains `.vg` and `AGENTS.md`.
2. Did you tell it **"Read AGENTS.md and strictly follow it."**? Without that it is just a chat.
3. Is vibegraph running for **this** project? The agent's first command (`tools/cmd/vibegraph-client
   hello`) fails with *vibegraph not running* otherwise — start `vibegraph <folder>` and tell the
   agent to try again.
4. Is `python3` installed? The client needs Python 3.8 or newer (`python3 --version`).
5. Did Claude Code ask for permission in its terminal? `.claude/settings.json` pre-approves the
   client, but if you changed it the agent may be waiting for you to allow a command.

The agent counts as connected once it said hello — while it is waiting for work, and for 90 seconds
after its last request. A long step (a big `npm install`) can make the chip say *connected* instead
of *waiting* — that is fine. Client commands you run yourself in a terminal (`ping`, `graphs`) do not
count as an agent.

## The agent stopped responding

* Look at its terminal: did the session end, hit a limit, or wait for a permission prompt?
* Start it again (`claude`, then the same sentence). Nothing is lost — events wait in the queue, and
  the agent's memory is in `agents/memory.md`.
* If it forgot what it was doing, tell it: *"Re-read AGENTS.md and continue."*

## "Port busy" or the wrong port

vibegraph uses port **4747**. When it is taken (another project, another program), it tries 4748,
4749 … up to 4767 and prints the one it got — always use the URL it prints. Previews use the next
free port after that (the startup line `vibegraph: previews on …` says which). To choose yourself:
`vibegraph <folder> --port 5000 --preview-port 5001` (an explicit port is not changed: if it is busy,
vibegraph stops with an error). `--port 0` picks any free ports.

## "Already running"

```
vibegraph: already running for /home/you/art/my-first-app at http://127.0.0.1:4747/ (pid 12345)
```

Only one vibegraph runs per project. Use the running one (the URL is printed, and the browser opens
there), or stop it first: `vibegraph stop <folder>` (or `Ctrl+C` in its terminal). `vibegraph list`
shows every running server. If the process is gone but the message stays, a stale
`util/instance.json` is cleaned up automatically on the next start.

## The page says "UI not built"

The server runs, but it cannot find the web interface. In the vibegraph checkout run `npm run build`
and start vibegraph again.

## "git is not installed"

vibegraph needs git for saving. Install it (`sudo apt install git`, `brew install git`, or
[git-scm.com](https://git-scm.com/)) and start again.

## Save fails

* **A git hook or signing failed** — the error toast shows git's message. Your files *are* written;
  fix the hook (or the signing setup) and save again.
* **"changed on disk"** — the file was changed by the agent or another program while you had unsaved
  edits. Save asks whether to **Overwrite**; or cancel and pick **Reload** on the notification to take
  the other version.
* **The project folder is ignored by an enclosing repository** — e.g. a dotfiles repo in your home
  folder ignoring everything. Run `git init` in the project folder, then save again.

## A compile seems stuck

The status bar says *Waiting for agent…* or the progress does not move.

* **Preparing … from …** — vibegraph is copying the previous app into the new compile first. That
  usually takes a moment; an app with many libraries (a big `node_modules`) takes longer on disks
  without copy-on-write. You can cancel it like any compile.
* **Waiting for agent…** — no agent picked it up. Is one connected (see above)? Is it busy with an
  earlier event? The Agent panel shows its status and how many events are queued.
* **A question is waiting** — the status bar shows "1 question"? The agent may be waiting for your
  answer. Click it.
* **The first compile** installs the build tools with npm and takes longer (and needs the internet).
* **Really stuck** — **Run → Cancel compile**, then compile again. If the agent's session died,
  restart it; the compile stays queued until an agent takes it.

A compile that was running (or being prepared) when vibegraph stopped is marked *failed —
interrupted (server restarted)*; just compile again.

## The disk is filling up

Every compile keeps its own copy of the app, including the libraries it installed (`node_modules`), so
many compiles of a big app take a lot of space. Open the **Compiles** panel and use **Delete old
compiles…** (keeps the newest 5 successful builds; you can change the number) or the bin on a single
row. The build the Preview shows as *latest* and compiles still in progress are never deleted. See
[Deleting old compiles](compiling-and-preview.md#deleting-old-compiles).

If a compile's *Preparing* step fails (for example because the disk is full), the Problems panel shows
a `seed-copy-failed` warning; the compile goes on and the agent builds the app from scratch.

## The compile failed

Read the error notification (the agent's summary) and the **Problems** panel. Common causes:

* the build tools could not be installed — check the internet connection and compile again;
* the graph contradicts itself in a way the agent could not resolve — fix the reported nodes;
* a library could not be installed — ask the agent for an alternative.

`agents/compiles/<id>/build.log` has the build output, `plan.md` the agent's reading of your graph.

## The preview is blank

* **No successful compile yet** — the Preview explains how to make one. Press `F5`.
* **The app is empty** — is anything wired into the App node's `content`? Only what is wired there
  becomes the page (the Problems panel warns about an App without wires).
* **An error in the app** — generated apps show runtime errors as a red banner in the page. Open the
  preview in a new tab and look at the browser console (F12), then tell the agent what it says, or ask
  it to fix it.
* **Old version** — the Preview reloads after every successful compile; click reload in its URL bar,
  or pick **Latest build** in the build selector.

## No sound

* Browsers only allow sound after you **click** or press a key on the page. Apps with sound show a
  *click to start* overlay — click it.
* Is something wired into an `audio/dac`? Without a dac nothing is audible.
* Check the volume: the dac's `volume`, your system, the browser tab (not muted?).
* In the Preview panel, click into the app first; some browsers treat the embedded frame separately.

## Camera, microphone or MIDI do not work

* The browser asks for permission the first time — check the address bar for a blocked-permission
  icon and allow it.
* The preview runs on `127.0.0.1` / `localhost`, which browsers treat as secure, so these features
  are available. Opening the preview from another device over the network (an `http://192.168…`
  address) is *not* secure for the browser and blocks camera, microphone and MIDI.
* Web MIDI works in Chrome, Edge and Opera (and Firefox with a permission prompt); Safari does not
  support it.
* Another app (a video call) may be using the camera or microphone.

## Attachments

* **A dropped file does nothing** — drop it on a node, on empty canvas or on the Inspector's
  Attachments section; elsewhere vibegraph only says *Drop files on a node or on the canvas*.
* **"… is larger than the attachment limit"** — 50 MB per file by default; start vibegraph with
  `--max-attachment-mb 200` for bigger ones, or make the file smaller.
* **A missing file** (*… is missing from assets/*) — click **Open** on the problem, then **Replace
  file…**. After cloning a project that uses Git LFS, run `git lfs pull`.
* **The PDF preview is blank** — use **Open in new tab** or **Download** right above it.
* **A sound has no ▶ or does not play** — MIDI files cannot be played in a browser; convert other
  formats to WAV or MP3.
* **Record audio / Take photo fails** — allow the microphone or camera in the address bar and open
  vibegraph on `localhost` / `127.0.0.1`.
* **The project grows** — every version of an attached file stays in git; see
  [Size, git and Git LFS](attachments.md#size-git-and-git-lfs) and
  [Cleaning up unused files](attachments.md#cleaning-up-unused-files).

More in [Attachments › Troubleshooting](attachments.md#troubleshooting).

## Shortcuts do nothing

* `Ctrl+N` opens a browser window in Chrome/Edge — use **File → New graph**.
* In Firefox `Ctrl+Shift+P` may open a private window — use `F1` for the command palette.
* While you type in a text field only save, compile and the palette work — click on the canvas
  first to use canvas keys like `Delete` or `Ctrl+D`.
* See [Keyboard and mouse](keyboard-and-mouse.md) for every shortcut.

## Files changed on disk but the editor does not update

vibegraph watches `graphs/`, `nodes/`, `assets/` and `.vg`. On network drives and in virtual machines (WSL's
`/mnt/c`, shared folders) file events do not arrive, so vibegraph polls those folders instead — it
detects this by itself on Linux (the startup output then says *watching files by polling*); force
it with `vibegraph <folder> --poll` (or `VIBEGRAPH_POLL=1`), switch it off with `--no-poll`. Reloading the page always shows
the files as they are on disk (unsaved edits are lost then).

## A name can't be changed to the same name in other letters

Renaming `Main` to `main` (or creating `Synth/pad` next to `synth/voice`) is refused: on macOS and
Windows both spellings are the same file or folder, so the save could lose it. Rename in two steps —
`Main` → `main-tmp`, save, then `main-tmp` → `main` and save again.

## I lost my changes

* **Unsaved edits** are kept in the browser tab only: closing or reloading it discards them (the
  browser asks first when something is unsaved).
* **Saved changes** are never lost: every save is a git commit — see
  [Git and history](git-and-history.md#going-back-in-time-with-git).
