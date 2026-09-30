# PROCESS.md — working on the sketch pad (`src/ui/attachments/sketch`)

The UI-wide process is [`../../PROCESS.md`](../../PROCESS.md) (TDD, test patterns, review checklist); the
module map and behaviour are in [`README.md`](README.md). This file adds what is specific to the pad.

## Loop

1. Pure first: `model` / `editorState` / `history` / `input` / `render` / `png` / `file` get a failing
   unit test (seeded randomness via `makeRng`, time budgets via `cpuMs`).
2. Pad behaviour: `SketchPad.test.tsx` (jsdom, stubbed `getContext`, injected `SketchPadIo`, the upload
   actions mocked at the module boundary).
3. Anything about focus, pointer capture, popups, layout or real keys needs an e2e test with real input
   (`e2e/sketch*.spec.ts`): jsdom does not do pointer capture (click targets), MUI focus restoring,
   CSS layout or the browser's default key actions — each hid a bug here.
4. Look at it: dark and light, a phone-sized window (390 × 844), every tool.

## Checklist (from the M3 review)

* Every popup of the pad (menus, Select lists, prompts) is portaled out of the dialog's element: give
  it `slotProps.root: MODAL_KEYSCOPE_PROPS` (Select: `MenuProps.slotProps.root`), or global keys run
  behind the pad.
* Keys that the app binds globally must also be `preventDefault`ed inside the pad (`swallowGlobalKey`),
  or the browser's own meaning (F5 reload, Ctrl+S "Save page as", Ctrl+P print) runs.
* Never swap one Dialog for another (loading → editor): the first one's focus restore sends the focus
  behind the pad for a moment — keys and paste land in the app.
* Handlers that must see keys wherever the focus is in the pad go on the Dialog **root** (a click beside
  the paper focuses the dialog container, outside the paper). Ignore events that bubble through React
  portals from popups (`e.currentTarget.contains(e.target)`).
* With pointer capture on the stage, `click` / `dblclick` land on the stage, not the canvas.
* Parsing untrusted files: no loops that depend on number precision (`s1e20 + 1`), no spreading huge
  byte ranges into `String.fromCharCode`, caps on inflated sizes.
* Key letters: `padKey(e)` (the typed Latin letter, else the physical key).

## Review log

- **2026-09-30, adversarial review of the M3 sketch pad.** Found and fixed (failing test first, each
  mutation-checked by restoring the old file from a scratch copy):
  1. **The project's global keys ran behind the pad.** The key scope sat on the dialog paper only, so
     Ctrl+S saved the project and F5 / Ctrl+Enter compiled it while the focus was in the Background
     menu, the paper-size list, the "Keep this sketch?" prompt or on the dialog margin after a click
     beside the paper (all outside the paper element); there the pad's own keys (tools, Ctrl+Z) did
     nothing either. Inside the scope the keys were not `preventDefault`ed, so a real browser would
     reload on F5 (losing the drawing) or open "Save page as" on Ctrl+S. → key scope + handlers on the
     dialog root and on every popup, global keys swallowed, **Ctrl+S / Ctrl+Enter save the sketch**, a
     `beforeunload` guard while there are unsaved changes (`sketch-keys.spec.ts`, `SketchPad.test.tsx`
     › key scope).
  2. **Focus fell behind the pad while it opened**: the loading dialog was replaced by the editor
     dialog, and MUI's focus restore sent the focus to the Inspector's "Sketch…" button for ~50 ms — a
     Ctrl+S / Ctrl+V pressed right away went to the app (a pasted screenshot would be attached to the
     node instead of becoming the background). → one Dialog for loading, error and editing.
  3. **A crafted sketch hung the tab**: `createIdSource` continued after the highest `sN` id with
     `++n`; for `s100000000000000000000` `1e20 + 1 === 1e20`, so `parseSketch`'s renumbering loop never
     ended with two such ids (and new strokes got duplicate ids). → only ids up to 9 digits count, and
     the source never returns a used id.
  4. **A huge iTXt chunk without a NUL near its start** was spread into `String.fromCharCode` (a
     RangeError on big inputs, against the module's "only PngError" contract). → keywords over the PNG
     limit (79 bytes) are malformed.
  5. **Sketch files from elsewhere**: a compressed iTXt chunk (another tool re-saved the PNG) lost the
     strokes; unreadable sketch data refused to open. → `readITxtText` inflates (capped at 64 MB, zip
     bombs give null), `readSketchFile` opens unreadable data as the picture with a note.
  6. **Phone-sized window**: the header overflowed (Close off-screen, the name field squashed). → the
     header wraps: title + Close on the first row, name / size / paper below.
  7. **A drag starting beside the paper selected the pad's text and drew nothing.** → gestures belong
     to the whole stage (a line may start in the margin; text only on the paper), `user-select: none`;
     `dblclick` moved to the stage too (pointer capture retargets it).
  8. **Tool keys did nothing on non-Latin layouts** (Russian `к` for R), nor the AZERTY digit keys or
     the German `[` `]` keys. → `padKey` falls back to the physical key.
  9. **Esc in the middle of a stroke closed the pad** (the stroke was lost). → ignored while a gesture
     runs.
  Checked and found sound with real input in Chromium (dark and light): every tool and its key and
  tooltip, one undo step per gesture (pen, marker, line, arrow, rect, ellipse, text, eraser whole / rub
  out, move, recolour, delete, opacity drag), Shift / Alt constraints, double-click text editing with
  unicode, the attached PNG against an independent decoder (every CRC, iTXt right before IEND, IHDR
  size, pixels of the strokes and the soft fill), reopen → identical strokes, stylus pressure (CDP pen
  events) and palm rejection (CDP touch), background from a file / a node picture / paste, fit and
  remove, a 2000- and 6000-stroke sketch (frame times equal to an empty pad's in headless Chromium).
  Not changed: transparent paper exports a PNG with alpha — how an image viewer shows dark ink on
  transparency is up to the viewer (white paper is the default).
