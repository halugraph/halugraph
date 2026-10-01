# halugraph wip build 20260930-103627 — M3 node attachments

Built from commit `ad7fde5` (+ uncommitted changes) on 2026-09-30T07:36:27.315Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8. No `npm install` needed — the server is a single bundled file.

```bash
node wip/20260930-103627/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Then open the printed URL. To attach the AI compiler, in another terminal:

```bash
cd ~/halugraph-test/my-project && claude
> Read AGENTS.md and strictly follow it.
```

## What's in this build

**Milestone M3: node attachments.** Any node can now carry files.

- **Reference** attachments show the agent what you mean: a layout sketch, a screenshot of an app you like, a
  mood board, an example sound. They are never shipped in the app.
- **Embedded** attachments ship inside the generated app: the sample a `media/audio` node plays, the picture of
  a `media/image` node, a CSV for `data/csv`, a texture for a shader.

### Works now

- **Attach in many ways.** Select a node and use the Inspector's **Attachments** section:
  - **Add file…**, or drag files onto the section;
  - **paste a screenshot** with Ctrl+V;
  - **Record audio** or **Take photo**;
  - **Sketch…**.

  On the canvas you can also:
  - drop files **on a node** to attach them;
  - drop files **on empty canvas** to create the matching node with the file embedded: a WAV becomes a
    `media/audio` node, an image a `media/image` node, and a PDF, text file or anything else a comment
    sticky;
  - paste a screenshot with nothing selected to get a sticky showing it.
- **Sketch pad.** Pen (pressure-aware), marker, eraser, line, arrow, rectangle, ellipse, text,
  select/move, colours, widths and undo/redo. You can trace over a background picture ("Draw over it…" works
  on any image attachment). Sketches are saved as PNG, so the agent can *see* them. **Edit sketch** reopens
  the strokes. Inside the pad, Ctrl+S and F5 never save or compile the project, and never reload the page.
- **On the canvas.** A paperclip badge with a count, a thumbnail of the first picture (toggle in the toolbar),
  a hover preview, and inline ▶ play for sounds (only one sound plays at a time, app-wide).
- **Viewer.** Lightbox for pictures and sketches, a player for audio and video, and previews for text, CSV,
  JSON and PDF.
- **Files.** They are stored once, content-addressed, in the project's `assets/` folder. Saving commits
  only the files your graphs use. **File → Clean up unused attachments…** removes the rest. The per-file limit
  is 50 MB (`--max-attachment-mb`); above 10 MB you get a warning about git history.
- **Compiles.** Attachments are copied into each compile's snapshot, and the agent sees them in
  `graph --resolved` (with size, picture dimensions and sound duration). Embeds are copied to
  `app/public/assets/<node>/…` and read in the app with `ctx.attachment(name)`.
- **New example.** `examples/sketch-to-app` has a layout sketch on the App node and an embedded chime.

### Try this

1. `node wip/20260930-103627/halugraph/bin/halugraph.js ~/halugraph-test/m3`, then open the printed URL.
2. Open `examples/sketch-to-app`. Click the App node's thumbnail (the viewer opens), then **Edit sketch**
   in the Inspector and add something. Press ▶ on the chime node.
3. In `main`, select the App node, choose **Sketch…** and draw the layout you want. Drop a sound file on
   the canvas, then paste a screenshot of an app you like with nothing selected.
4. Save (Ctrl+S): `git show --stat` in the project lists the `assets/` files.
5. Attach Claude (`cd ~/halugraph-test/m3 && claude`, then "Read AGENTS.md and strictly follow it.") and
   press F5. The agent opens your sketch and screenshot with its Read tool and ships the sound in the app.
   Watch plan.md say how it read the sketch.

### Known gaps (next: M4 Windows → M5 terminal + agent launcher → M6 MCP)

- A PDF may preview blank inside the viewer in Chromium; use "Open in new tab" or Download.
- The Problems panel can list a file as unused when only a graph file with YAML errors mentions it (the
  server still refuses to delete it).
- No zoom or pan inside the sketch pad, and no drag-to-reorder of attachments (use the menu or Alt+↑/↓).
- A real Claude Code agent has not yet compiled with attachments end to end. The procedure was executed
  by hand, command by command. Please try step 5.

### Test status

Typecheck clean. 6327 vitest (+1 skipped), 244 python and 195 Playwright tests are green, including an
attachments journey driven by the real mouse and keyboard.
