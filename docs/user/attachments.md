# Attachments

Some things are faster to show than to say: a sketch of the layout, a screenshot of an app you like, a
photo of a pedal board, the exact sound you want. Any node can carry files — **attachments** — and the
agent uses them when it compiles. Other files are simply part of the app: the sample a `media/audio`
node plays, the picture a `media/image` node shows, the table behind `data/csv`.

```
 a sketch on the App node      ── reference ──▶  the agent looks at it and builds the page to match
 a chime on a media/audio node ── embed ──────▶  copied into the app, played on every tap
```

Open **examples/sketch-to-app** in the Explorer to see both: the App carries a hand-drawn layout
sketch, the chime node carries the sound it plays.

## Reference or embed

Every attachment has a **role**. Switch it with the **Reference | Embed** toggle next to the
attachment in the Inspector.

| role | what happens to the file | good for |
|---|---|---|
| **Reference** | guides the agent while it compiles; **never** shipped in your app | layout sketches, screenshots of apps you like, mood boards, a photo of a hand-drawn UI, an example sound ("this kind of kick"), a spec PDF |
| **Embed** | copied into the app and played, shown or read by the node at runtime | the sample a `media/audio` node plays, the picture of `media/image`, the video of `media/video`, the table of `data/csv`, the data of `data/json`, a texture for `graphics/shader`, a font or 3D model in `data/file` |

The node type decides the default. On `media/audio` a WAV is embedded; on the App, a comment or a
`ui/slider` everything is a reference. **Embed** is only offered where the node's type can use the
file (the Inspector says why when it cannot). Sketches start as references.

The Inspector shows what a node takes, e.g. on `media/audio`: *The sound to play. Embeds audio/mpeg,
audio/wav, …* — and on the App: *App mock-ups, sketches and screenshots of the look you want.*

Examples:

* **App** + a sketch: *"the title on top, the big round bell in the middle, the status line under it"*
  — reference.
* **ui/knob** + a screenshot of a synth plug-in: *"knobs that look like these"* — reference.
* **media/audio** + `kick.wav` — embed: the app plays exactly this sample.
* **comment** + a mood board: a note for the whole graph — reference.

## Adding attachments

Select a node; its **Attachments** section is in the [Inspector](editor.md#inspector). The header has
four buttons, and the dashed box below the list takes drops, pastes and clicks:

| how | where |
|---|---|
| **Add files…** (paperclip) | the Inspector header, or the dashed box (*Drop files here, paste a screenshot (Ctrl+V) or browse…*); right-click a node → **Attach file…**; the command palette → *Attach file…* |
| **Drag files** from your desktop | onto the Inspector's Attachments section, onto a node on the canvas, or onto empty canvas ([below](#dropping-files-on-the-canvas)) |
| **Paste a screenshot** (`Ctrl+V`) | into the Inspector while a node is shown there, or on the canvas ([below](#pasting-a-screenshot)) |
| **Record audio…** (microphone) | the Inspector header, the node's right-click menu, the palette |
| **Take photo…** (camera) | the Inspector header, the node's right-click menu, the palette |
| **Sketch…** (pen) | the Inspector header, the node's right-click menu, the palette — see [The sketch pad](#the-sketch-pad) |

Adding files is **one undo step**, however many you add at once. Uploads show their progress in the
Inspector (✕ cancels one) and, for longer ones, on a card at the bottom centre (**Cancel**). A cancelled
upload attaches nothing. The palette commands act on the one selected node.

### Dropping files on the canvas

While you drag files over the canvas, it shows where they will go:

* **on a node** — the node lights up (*Drop to attach to …*): the files are attached to it;
* **on empty canvas** — a dashed frame (*Drop to add a node for each file*): each file becomes a new
  node that holds it, all selected, one undo step:

| file | new node | role |
|---|---|---|
| a picture (PNG, JPEG, GIF, WebP, SVG …) | `media/image` | embed |
| a sound browsers can play (WAV, MP3, OGG, WebM, FLAC, AAC, M4A) | `media/audio` | embed |
| a video (MP4, WebM …) | `media/video` | embed |
| CSV or TSV | `data/csv` | embed |
| JSON | `data/json` | embed |
| MIDI, AIFF, a font, a 3D model | `data/file` | embed |
| anything else (PDF, text, markdown, zip …) | a `comment` sticky holding it | reference |

A file dropped anywhere else (a panel, the status bar) is never opened by the browser — halugraph
stays where it is and says *Drop files on a node or on the canvas*.

### Pasting a screenshot

Take a screenshot (it lands on the clipboard), click into halugraph and press `Ctrl+V`:

* **nothing selected** on the canvas → a **sticky note** showing the picture, sized to fit it, at the
  pointer — a reference the agent sees with the rest of the graph;
* **one node selected** → the picture is attached to that node;
* **several nodes selected** → halugraph asks you to select one node (or none);
* in the **Inspector** (anywhere in the node's view) → attached to that node. In a text field, text on
  the clipboard is pasted as text, as usual.

Pasted pictures are named `screenshot.png` (`screenshot 2.png` on a node that already has one). Copying nodes and
pasting them still works as before: `Ctrl+V` pastes nodes when the clipboard holds nodes.

### Recording a sound

**Record audio…** asks the browser for the microphone and starts recording right away, with a live
level meter. **Stop** ends it (it stops by itself after 5 minutes). Listen to the take, give it a name
and a description, then **Attach** — or **Record again** / **Discard**. The recording is a WebM file
(Opus) — or OGG / M4A in a browser that cannot record WebM. Starting a recording stops any sound that
is playing in halugraph.

### Taking a photo

**Take photo…** shows the camera; **Take photo** freezes the picture, **Retake** tries again, the
switch button changes camera when you have several. **Attach** adds it as a JPEG.

Both need a microphone or camera and the browser's permission (halugraph on `localhost` or `https`);
when the browser blocks it, the dialog says how to allow it.

## The sketch pad

**Sketch…** opens a drawing pad on top of everything. Draw the layout you have in mind, circle what
matters, add arrows and a few words — the agent looks at the result like at any picture.

```
 ┌ New sketch · on app · [ sketch ]          [ Landscape · 1280×800 ▾ ] [ paper ]  ×  ┐
 │ colours 1–8 · widths [ ] · Background · undo / redo · Clear                        │
 │ tools │                                                                            │
 │ V P M │                        the paper                                           │
 │ E L A │                                                                            │
 │ R O T │                                                                            │
 │ Saved as a PNG the agent can look at …                 Cancel   Attach sketch      │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

### Tools

| tool | key | what it does |
|---|---|---|
| **Select** | `V` | click a stroke (`Shift`+click adds), drag a box around several, drag to move them; a colour click recolours them; `Delete` removes them |
| **Pen** | `P` | smooth ink; with a stylus it follows the pressure (and ignores your palm) |
| **Marker** | `M` | wide and see-through, for highlighting |
| **Eraser** | `E` | *Whole strokes* removes each stroke you touch; *Rub out* erases just where you rub |
| **Line** | `L` | `Shift` snaps to 15° steps |
| **Arrow** | `A` | `Shift` snaps to 15° steps — "this moves there" |
| **Rectangle** | `R` | `Shift` for a square, `Alt` to draw from the centre; **Fill** tints the inside |
| **Ellipse** | `O` | `Shift` for a circle, `Alt` from the centre; **Fill** tints the inside |
| **Text** | `T` | click and type; `Enter` finishes, `Shift+Enter` starts a new line. Double-click a text with Select (or click it with Text) to change it |

Above the paper: eight colours (keys `1`–`8`: ink, tomato, tangerine, sunflower, leaf, sky, violet,
chalk) plus **any colour** (the rainbow swatch), four widths (`[` thinner, `]` wider), **Background**,
undo / redo and **Clear**. Every stroke, move or colour change is one undo step: `Ctrl+Z`, redo with
`Ctrl+Shift+Z` or `Ctrl+Y`. `Ctrl+A` selects everything. A stroke may start in the grey margin next to
the paper. All the keys are in [Keyboard and mouse](keyboard-and-mouse.md#sketch-pad).

### Paper

The size list at the top: **Landscape** 1280×800, **Portrait** 800×1280, **Square** 1024×1024,
**Wide 16:9** 1600×900 and **Phone** 780×1688. Next to it: **white**, **dark** or **transparent**
paper. Black ink turns white on dark paper (and back), so the drawing stays visible.

### Tracing over a picture

To draw over a screenshot, press `Ctrl+V` in the pad, drop a picture on the paper, or pick one under
**Background** — the node's own pictures are listed there, or *Choose a picture…*. The slider sets how
faint it is; **Fit the paper to the picture** and **Remove the background** are in the same menu. A
fresh sketch takes the picture's shape. The background is saved inside the sketch.

**Draw over it…** does this in one step for a picture that is already attached: in the Inspector's
⋮ menu of the picture, in the viewer, or right-click the node → **Draw over “…”…**. The pad opens
(*Draw over picture*) with the picture as its background; **Attach sketch** adds a **new** sketch
named *“<picture> sketch”*, and the picture itself stays attached as it is.

### Saving and changing a sketch

Give the sketch a name at the top (new sketches are called *sketch*, *sketch 2* …), then
**Attach sketch** (or `Ctrl+S` / `Ctrl+Enter`). It is saved as a PNG picture, `<name>.sketch.png`, with
your strokes kept inside the file. To change it later: **Edit sketch** in the Inspector's ⋮ menu or in
the viewer — every stroke is still editable — then **Save changes**. The sketch keeps its name, role and
description; the old version stays in the project until you
[clean up](#cleaning-up-unused-files). After saving, the canvas has the keyboard again, so `Ctrl+Z`
undoes the whole change at once.

`Esc` first clears a selection, then closes the pad; with unsaved strokes it asks *Keep this sketch?*
(**Keep drawing**, **Discard**, or **Attach sketch** / **Save changes**). A click beside the pad never
closes it. While the pad is open, the project's keys (`Ctrl+S` save, `F5` compile, `Ctrl+P` …) are
switched off, so they can never save or compile behind your drawing.

**Tip:** add a description saying what the sketch shows — *"Two big knobs on top, the waveform below,
dark background"*. The agent reads it with the picture.

## In the Inspector

Each attachment is a row: a thumbnail (a picture, a sketch, a video frame, a waveform for sounds, an
icon for anything else), its **name**, a short line with its type, size and duration (*WAV · 0.8 s ·
34 KB*), the **Reference | Embed** toggle and a **description**.

* **Click the thumbnail** to open the viewer — or, for a sound, to play and pause it.
* **Rename** by clicking the name. Names are unique per node (letter case does not count); the app's
  code finds an embedded file by its name.
* **Describe** it in the field below. For sounds the placeholder says it: *the agent cannot hear it*.
  One burst of typing is one undo step.
* The **⋮** menu: **Open**, **Edit sketch** (sketches), **Draw over it…** (pictures), **Replace
  file…** (keeps name, role and description), **Move up** / **Move down**, **Download**, **Remove**.
  Removing an embed asks first, because the app stops finding it after the next compile.
* `Alt+↑` / `Alt+↓` on a row move it; `Delete` on a focused thumbnail removes it. The first picture or
  sketch is the node's thumbnail on the canvas — move another one up to show it instead.
* A file over 10 MB gets a ⚠ (see [Size, git and Git LFS](#size-git-and-git-lfs)).
* A missing file says **Missing file · Replace…**.

## On the canvas

* A **paperclip** with a count in the node's header shows it has attachments; point at it for their
  names and roles, click it to open the only one (or pick one from a small menu).
* The **first picture or sketch** shows as a thumbnail under the action. Point at it for a larger
  preview; double-click it to open the viewer. **Show attachment thumbnails** in the canvas toolbar
  hides and shows them (remembered in this browser; also *Toggle attachment thumbnails* in the
  palette).
* **Sounds** get a play row with their name and length (up to two per node): click ▶ to listen, click
  again to pause. `Enter` or `Space` on a focused play row works too.
* A **comment** with a picture shows the picture as the sticky note, with your text as its caption.
* A missing picture reads *“… is missing”*; a missing sound shows a dashed **missing** row instead of
  ▶ — click it to open the viewer and **Replace file…**.
* **Right-click** a node for **Attach file…**, **Sketch…**, **Record audio…**, **Take photo…**,
  **Open “…”** (or *Open attachment* ▸ with several) and **Draw over “…”…** for its pictures.

Only one sound plays at a time in the whole window: starting another one — on the canvas, in the
Inspector, in the viewer — stops the first, and so does starting a recording.

Durations read the same everywhere: *0.8 s* below a second, otherwise *0:05*, *1:02:03*.

## The viewer

Opens from a thumbnail, the paperclip, the node's menu or the **Open** button of a problem.

* **Pictures and sketches** fit the window: the wheel zooms around the pointer, drag pans, double-click
  toggles *fit* and *100 %*; `+` / `-` zoom, `0` fits, `1` shows actual size. Sketches have **Edit
  sketch**, other pictures **Draw over it…**.
* **Sounds and videos** play in a player.
* **CSV / TSV** show as a table (the first 1000 rows), **JSON** pretty-printed, **text** as it is (the
  first 1 MB).
* **PDF** shows in a frame — if it stays blank, your browser does not show PDFs there: use **Open in new
  tab** or **Download** right above it.
* Anything else shows its facts and a download link; every file can be opened in a new tab or
  downloaded from the title bar.

`←` / `→` go to the node's previous / next attachment, `Esc` (or ✕) closes the viewer.

## What the agent does with them

When you compile, the agent gets the graph with every node's attachments: name, role, type, size,
picture size, duration and your description. The files themselves are copied into the compile's
snapshot (`agents/compiles/<id>/input/assets/`), so later edits never change a running compile.

* **References.** It opens every picture, sketch and PDF and treats it as part of the node's action;
  its `plan.md` says how it read each one. The agent **cannot hear**: for a sound it relies on your
  description, and asks you when a sound decides something and has none. So describe sounds (*"a dry,
  punchy 808 kick, short decay"*).
* **Embeds.** It copies each file into the app (`app/public/assets/<node id>/`), and the node's code
  loads it by its name (`ctx.attachment("chime")`). The Preview plays it from the build like any other
  part of your app. Renaming an embed is fine: the node counts as changed, so the next compile
  rewrites its code with the new name.
* **On a comment**, attachments are references for the whole graph.
* A **changed** attachment (a new file, a new role or description) makes that node count as changed, so
  the next compile regenerates it; unchanged nodes are reused.

The agent never changes, renames or deletes files in `assets/` — they are yours. See
[The AI agent](agent.md#attachments) and [Compiling and preview](compiling-and-preview.md#attachments-in-a-compile).

## Where the files live

Attached files are stored in the project's `assets/` folder, named `<fingerprint>-<name>`, e.g.
`assets/4c6c216fde7979a9-chime.wav`: the 16 characters are a fingerprint of the content. So the same
file attached twice is stored once, and a changed file is a new file. The graph file only stores the
path (see [File formats](file-formats.md#attachments)). Copying, pasting, duplicating nodes or
[extracting a subgraph](subgraphs.md) keeps their attachments — they point at the same files.

Never rename, edit or move files in `assets/` by hand: the graphs point at these exact names. Attach
files through halugraph, and use **Replace file…** or **Edit sketch** to change one.

## Size, git and Git LFS

* A single attachment can be up to **50 MB**. A bigger file is refused before it is uploaded, with the
  limit in the message. To allow bigger files start halugraph with `--max-attachment-mb 200` (or set
  `HALUGRAPH_MAX_ATTACHMENT_MB=200`).
* **Saving commits** the attached files together with the graph, so they are part of your project's
  history. Files you attached but never saved in a graph are not committed.
* **Every saved version stays in git.** Each re-recorded take or edited sketch is a new file; the old
  ones you saved stay in the history for good, so big files make the repository grow. Above 10 MB halugraph warns you.
  Keep recordings and videos short (compress them), and scale big pictures down.
* For many big files, use [Git LFS](https://git-lfs.com/): install it once, then in the project
  folder run `git lfs install` and `git lfs track "assets/*.wav" "assets/*.mp4"`, and save. halugraph's
  saves then store those files in LFS. Everyone who clones the project needs Git LFS too.

## Cleaning up unused files

A file that no node uses any more (you removed the attachment, replaced it, edited a sketch) stays in
`assets/`, so **Undo** can bring it back. The Problems panel lists it as info (*… is not attached to
any node*) once the graph is saved without it.

**File → Clean up unused attachments…** (or **Clean up…** on that problem) lists those files with
their sizes and removes them in one commit. It never removes a file that an open graph still uses
(even unsaved), a file that is still uploading, or a file that a broken graph file might use — those
are kept, and the message says which and why. Committed versions stay in the git history; undo in a
graph cannot bring cleaned-up files back.

## Problems with attachments

| problem | means | do |
|---|---|---|
| ⛔ *the file … is missing from assets/* | the graph points at a file that is not there (deleted, not pulled) | **Open** → **Replace file…**, or remove the attachment |
| ⚠ *… is embedded in node …, but … takes …* | an embed the node cannot use (e.g. a PDF on `media/audio`), or an embed on a comment, which is never built into the app | make it a **Reference**, or use a node type that takes it |
| ⛔ *Node … has two attachments named …* | two attachments of a node share a name (letter case does not count) | rename one |
| ⛔ *… points to …, which is not a file in assets/* | a hand-edited graph file points outside `assets/`; the agent never opens it | attach the file again through halugraph |
| ℹ *… is not attached to any node* | a file nothing uses | **Clean up…** |

## Troubleshooting

* **The PDF preview is blank** — use **Open in new tab** or **Download** above it; some browsers do not
  show PDFs inside halugraph.
* **A sound does not play** (*could not be played*) — browsers play WAV, MP3, OGG, WebM, FLAC, AAC
  and M4A; AIFF plays in Safari only. MIDI files are notes, not sound, so they have no ▶ at all (the
  agent can still use them in a `data/file` node). Convert the file to WAV or MP3, or describe it.
* **A picture shows as broken** — the browser cannot show this format (TIFF, HEIC on most browsers);
  export it as PNG or JPEG.
* **A file is missing after cloning or pulling** — the project uses Git LFS and `git lfs pull` has not
  run, or the file was never committed (the graph was edited or committed outside halugraph). The
  problem's **Open** → **Replace file…** fixes a single one.
* **"… is larger than the attachment limit"** — see [Size, git and Git LFS](#size-git-and-git-lfs).
* **The microphone or camera does not start** — allow it in the address bar (the icon at its left),
  close other apps that use it, and open halugraph as `localhost` or `127.0.0.1` (a network address
  like `http://192.168…` blocks both).
* **Dropping a file on a panel does nothing** — drop it on a node or on the canvas, or on the
  Inspector's Attachments section.
* **Clean up keeps a file** — an open graph still uses it (save or undo first), an upload is still
  running, or a graph file with YAML errors mentions it; fix that file (the message names it).
