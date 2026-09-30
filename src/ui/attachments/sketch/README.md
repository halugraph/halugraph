# Sketch pad (`src/ui/attachments/sketch`)

The built-in sketch pad of spec §12 ("Sketch…"): artists draw a layout, a mood or an arrow saying
"this moves" and attach it to a node. It saves a **PNG** named `<name>.sketch.png` — Claude Code's Read
tool shows PNGs as pictures — with the editable strokes and the background as JSON in an `iTXt` chunk
(keyword `vibegraph-sketch`), so **Edit sketch** reopens them.

```
openSketch {graph, nodeId, name?}  ──▶ SketchPadHost ──lazy──▶ SketchPad (dialog)
                                                    │  session.openSketch: new (unique name) | *.sketch.png → iTXt → strokes | any other picture → "Draw over it…" (NEW sketch, picture = background, never parsed as PNG chunks)
                                                    ▼
             ToolRail · BrushBar · SketchStage (base canvas = cache, overlay = gesture) · footer
                                                    │  Save: dom.exportSketchPng (canvas.toBlob + iTXt)
                                                    ▼
             session.saveSketch → state/attachments attachFiles (new, role reference) | replaceAttachmentFile (edit)
```

## Modules

| file | what |
|---|---|
| `png.ts` | tiny PNG chunk reader / writer: CRC32, `readPngChunks` (signature, lengths, types, CRC, IHDR first, IEND; `PngError` on anything malformed), `writePng`, iTXt `encodeITxt` / `decodeITxt` (keywords over 79 bytes are malformed), `withITxt` (replace + insert before IEND), `readITxt` (uncompressed), `readITxtText` (async; also inflates a compressed chunk with `DecompressionStream`, capped at `MAX_ITXT_TEXT_BYTES`), `removeITxt` |
| `model.ts` | the document: `Sketch` (size, paper, background, strokes), stroke kinds (`pen`, `marker`, `line`, `arrow`, `rect`, `ellipse`, `text`), presets (sizes, 8-colour palette, widths), geometry (bounds cached per stroke, hit testing, `strokeTouches`), edits (`addStroke`, `moveStrokes`, `eraseStrokes`, `erasePartial`, `resizeSketch`, …), JSON (`serializeSketch`, `parseSketch` with repairs + warnings, `SketchFormatError`) |
| `history.ts` | immutable undo stack (`pushHistory`, `replacePresent`, `undoHistory`, `redoHistory`; 300 steps) |
| `editorState.ts` | the pad's reducer: document history, tool, colour, width, eraser mode, fill, selection, text draft; dirty = `present !== saved` |
| `input.ts` | pointer → data: `inputPressure`, palm rejection (`acceptPointer`), `FreehandBuilder` (streamline smoothing, pressure easing, de-dup), `constrainShape` (Shift / Alt), `toPaper`, `fitScale` |
| `render.ts` | Canvas 2D drawing shared by screen and export (`Ctx` = the used subset): `renderSketch`, `drawStroke` (pressure pens as ONE filled outline), `damage` + `renderRegion` (repaint only what changed), `isAppend`, selection frame, eraser ring |
| `cursors.ts` | brush ring cursor at the real tip size; per-tool cursors |
| `file.ts` | `sketchFileName` (`<name>.sketch.png`), `encodeSketchPng`, `decodeSketchFile` (sync, `sketch` \| `image`), `readSketchFile` (what the pad opens: compressed chunks too; unreadable sketch data → `image` with a `note`) |
| `dom.ts` | browser glue (canvas factory injectable): `exportSketchPng`, `imageToBackground` (≤ 1600 px, JPEG or PNG when transparent), `loadImage`, `blobToImage`, `fetchBytes` |
| `session.ts` | `openSketch(target)` (what the pad starts with, `SketchOpenError`), `saveSketch` (attach / replace through `state/attachments.ts`), `sketchNameProblem` |
| `SketchStage.tsx` | the paper: two stacked canvases at paper resolution, scaled to fit; all pointer gestures (on the whole stage, so a stroke may start in the margin); the text box; drop target |
| `tools.tsx` | `TOOLS` (label, key, hint, icon), `ToolRail`, `BrushBar` (colours, widths, tool options, background, undo / redo, clear) |
| `SketchPad.tsx` | ONE dialog for loading / error / editing (the focus never falls back behind the pad); header (name, size, paper; wraps on phones), keys (`padKey`: layout-safe), paste, background menu, save, confirmations, the modal key scope; `SketchPadIo` for tests |
| `SketchPadHost.tsx` | mounted once in the app shell; opens the pad on `openSketch` (one at a time). On close (`onClose(saved?)`) `handBackKeyboard` gives the graph's canvas the keyboard on the next tick after Attach / Save changes (Ctrl+Z undoes it at once) and whenever the focus fell to `<body>` (the opener — an "Edit sketch" menu item — is gone); never out of a dialog / menu that took it meanwhile, never when the graph has no editor |

## Behaviour

* **Tools** (keys in tooltips): Select `V`, Pen `P` (pressure from a stylus, smoothed), Marker `M`
  (3× wider, 40 % opacity), Eraser `E` (*Whole strokes* or *Rub out*: cuts pen / marker strokes, turns
  touched shapes into pen pieces, removes touched text), Line `L`, Arrow `A`, Rectangle `R`, Ellipse `O`
  (Shift = 15° / square / circle, Alt = from the centre; *Fill* = a soft tint), Text `T` (Enter
  finishes, Shift+Enter new line, Esc finishes; click a text with the Text tool or double-click it with
  Select to edit). `1`–`8` colours (+ any colour, remembered as a 9th swatch), `[` `]` width. Keys go by
  the typed letter, else the physical key (`padKey`), so they work on Cyrillic / Greek layouts, AZERTY
  digits and the German `[` `]` keys. **Ctrl+S** / **Ctrl+Enter** save the sketch.
* **Key scope**: the dialog root (paper, margin, backdrop) and every popup of the pad (Background menu,
  paper-size list, prompts) carry `MODAL_KEYSCOPE_PROPS`, so the project's global keys (Save, Compile,
  Quick open …) never run behind the pad; the pad also `preventDefault`s them (`swallowGlobalKey`), so
  the browser's F5 reload / "Save page as" / print cannot lose the drawing. Keys typed in a popup never
  switch tools. An unsaved drawing asks before the page unloads (`beforeunload`).
* **Stage**: gestures belong to the whole stage — a line may start in the grey margin and run onto the
  paper (clipped), a selection box may start beside it, and dragging there never selects text. Text is
  only placed on the paper. Esc while a stroke is being drawn does nothing (finish the stroke first).
* **Select**: click (Shift toggles), drag a box, drag to move (one undo step), Delete, Ctrl+A,
  a colour click recolours the selection. Esc deselects before it closes the pad.
* **Undo / redo**: Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y and the buttons — the pad's own history (one step per
  gesture), handled by the dialog's key handler, never a global listener. Keys wait while a gesture runs.
* **Paper**: sizes Landscape 1280×800, Portrait 800×1280, Square 1024², Wide 1600×900, Phone 780×1688;
  white, dark or transparent (checkerboard; saved with alpha). Ink and chalk strokes follow the paper
  (black ↔ white) so the drawing stays visible.
* **Draw over it…** (viewer, Inspector row menu, canvas node menu): `openSketch` with the name of a picture that is
  not a `*.sketch.png` opens a NEW sketch titled *Draw over picture*, named `<picture name> sketch` (unique on the
  node), with the picture as the background at full opacity and the paper at its size; *Attach sketch* adds it as a
  new `*.sketch.png` reference and the picture stays attached unchanged (`OpenedSketch.drawingOver`). The picture's
  bytes are only decoded by the browser, so any picture the browser shows works.
* **Background to trace**: Ctrl+V a screenshot, drop a picture on the paper, *Choose a picture…*, or
  one of the node's image attachments. Stored inside the sketch JSON as a data URL (≤ 1600 px long
  side), so the file is self-contained; a fresh sketch takes the picture's shape. Opacity slider (one
  undo step per drag), *Fit the paper to the picture*, *Remove the background*.
* **Open**: no name → a new sketch named `sketch` (unique on the node via `suggestAttachmentName`);
  the name of a `*.sketch.png` → its PNG is fetched and its chunk parsed (`readSketchFile`). A
  `*.sketch.png` without our chunk (another tool re-saved it without it) opens as the background at
  full opacity and saving replaces it with a real sketch; a compressed chunk is inflated; sketch data
  that cannot be read at all opens the picture the same way, with a note saying why. The name of any
  **other** picture → *Draw over it…* (above): never parsed, a new sketch. Repairs (unreadable strokes, a
  newer format version) are listed above the buttons.
* **Save**: new → `attachFiles(graph, node, [<name>.sketch.png], { name, role: 'reference' })`;
  edit → `replaceAttachmentFile(…, name, blob, <name>.sketch.png)` (name, role, description kept). One
  graph undo step either way. Unsaved changes → *Keep this sketch?* (Keep drawing / Discard / Save);
  a stray backdrop click never closes the pad.
* **Performance** (2000 pressure strokes, headless Chromium): drawing a stroke adds just that stroke to
  the cached base canvas (16.7 ms frames); undo, erasing and moves repaint only the damaged region
  (`damage` → `renderRegion`, a clipped repaint); a drag renders the selection once into its own bitmap
  and each frame is one `drawImage`. Unit budgets: `model.test.ts`, `render.test.ts` (`cpuMs`).

## Sketch JSON (version 1)

```json
{ "format": "vibegraph-sketch", "version": 1, "width": 1280, "height": 800, "paper": "white",
  "background": { "src": "data:image/jpeg;base64,…", "x": 0, "y": 0, "width": 1280, "height": 720, "opacity": 0.5 },
  "strokes": [
    { "id": "s1", "kind": "pen", "color": "#1d1d1f", "width": 4, "points": [[10, 20, 0.5], [12, 24, 0.61]] },
    { "id": "s2", "kind": "rect", "color": "#0090ff", "width": 4, "from": [100, 100], "to": [300, 200], "fill": true },
    { "id": "s3", "kind": "text", "color": "#e5484d", "size": 32, "at": [120, 240], "text": "Play button" } ] }
```

Coordinates are paper pixels (rounded to 0.01), pressure 0…1 (0.001). Colours are hex only; the
background must be a `data:image/(png|jpeg|webp|gif);base64,` URL (a remote URL or SVG is dropped — a
crafted file can never make the UI fetch or run anything). Limits: 20 000 strokes, 20 000 points per
stroke, 10 000 characters per text, paper 16–4096 px.

## Tests

`npx vitest run src/ui/attachments/sketch` (jsdom; the pad tests stub `getContext` and inject
`SketchPadIo`, the upload actions are mocked at the module boundary) and
`npx playwright test e2e/sketch.spec.ts e2e/sketch-keys.spec.ts e2e/sketch-tools.spec.ts` (real server,
real mouse / keyboard / clipboard / CDP pen and touch):

| spec | covers |
|---|---|
| `sketch.spec.ts` | the happy path: draw, undo / redo, attach, Save commits, Edit sketch replaces; paste a screenshot; close with changes |
| `sketch-keys.spec.ts` | the modal key scope: Ctrl+S / F5 / Ctrl+Enter / Ctrl+P never save, compile or open anything behind the pad (paper, margin after a stray click, Background menu, paper-size list, prompt); Ctrl+Z undoes a stroke; Ctrl+S attaches the sketch |
| `sketch-tools.spec.ts` | every tool by its key with one undo step per gesture; select / move / recolour / delete; double-click text; the attached PNG decoded by an independent decoder (`node:zlib`: CRCs, iTXt before IEND, pixels); reopening = identical strokes; stylus pressure + palm rejection (CDP); strokes from the margin; background (file, node picture, opacity drag = one step, fit, remove); compressed / garbled / chunk-less files; 2000 strokes stay responsive; a phone-sized window |

Review history and the classes of bugs found: [`PROCESS.md`](PROCESS.md).
