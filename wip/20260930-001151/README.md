# halugraph wip build 20260930-001151 — M2 web UI

Built from commit `a82f768` (+ uncommitted changes) on 2026-09-29T21:11:51.612Z.

## Run it

Requirements: Node ≥ 22, git, python3 ≥ 3.8. No `npm install` needed — the server is a single bundled file.

```bash
node wip/20260930-001151/halugraph/bin/halugraph.js ~/halugraph-test/my-project
# optional flags: --port 4747 --host 127.0.0.1 --no-open
```

Then open the printed URL. To attach the AI compiler, in another terminal:

```bash
cd ~/halugraph-test/my-project && claude
> Read AGENTS.md and strictly follow it.
```

## What's in this build

**Milestone M2: the web UI.** You can now patch, describe, save, compile and preview entirely in the
browser. Generated apps are TypeScript. Previews run on their own origin (a second port).

### Works now

- **Graph editor.**
  - Drag node types in from the Library, or double-click / Space for quick-add.
  - Wire port to port. Drag a wire end to re-assign it; drop it on empty canvas to delete it.
  - **Shift+drag or right-drag from a port** moves all of its wires at once.
  - Middle-drag or right-drag pans, and a right-click without moving opens context menus.
  - Also: undo/redo, copy/paste (as YAML), Ctrl+G extract to subgraph, Tidy up, minimap, and a YAML
    Source view.
- **Custom ports (new).** Every node has a small `+` after its last input and output.
  - Click it to add a port and type its name and description.
  - Drop a wire (or a whole bulk rewire) on it to create a port that is named, described and wired
    automatically.
  - Custom ports have a dashed ring. Their menu has "Add to node type defaults".
  - The agent sees them as `custom: true`, with their descriptions.
- **Inspector.** Write each node's action (the main thing an artist writes). Edit id, label and ports
  (defined and custom groups, with descriptions). Also: subgraph target and Sync ports, graph properties,
  and "Ask the agent about this node".
- **Panels.**
  - Explorer: trees with folders, inline rename, drag to move, New app graph.
  - Library: search, categories, Recent, hover cards.
  - Problems: grouped, filterable, click to reveal, "Ask agent to fix".
  - Agent: presence, the queue, a timeline, messages, open questions.
  - Preview: device sizes and a build picker.
  - Compiles: progress, cancel, **Delete compile / Delete old compiles…**.
  - Also: History (git commits), Welcome (examples gallery) and the node type editor.
- **Help.** Documentation panel (13 pages plus a generated node reference), a searchable shortcuts dialog,
  and an **interactive 3-minute tutorial** (Help → Tutorial). The tutorial works in its own scratch graph
  and never touches `main`.
- **Compiles are faster (new).** Each compile starts from a copy of the previous compile's app, including
  `node_modules` and caches, preferring the same graph. The agent only updates what changed. The status
  bar shows "Preparing … from …" while it copies. Old compiles can be deleted from the Compiles panel.

### Try this

1. `node wip/20260930-001151/halugraph/bin/halugraph.js ~/halugraph-test/m2`, then open the printed URL.
2. Take the tutorial (the invitation card bottom-left, or Help → Tutorial). It builds a click counter.
3. Open `examples/synth`, then right-drag from a port that has wires onto another port: all of its
   wires move. Ctrl+Z undoes it.
4. Click a node's `+` to invent an input. Then drag a wire from another node's output onto a `+` and
   watch the port name and describe itself.
5. Attach the compiler: `cd ~/halugraph-test/m2 && claude`, then say "Read AGENTS.md and strictly follow
   it." Press **F5** and watch the status bar, the Compiles panel and the Preview. Compile again after a
   small change: the second compile starts from the first one's app (see `seededFrom` in the compile
   event, and the "Preparing" row).
6. For a quick look at every panel in both themes: `node scripts/screenshots.mjs /tmp/hlg-shots` (from the
   repo).

### Known gaps (next: M3 MCP → M4 terminal + agent launcher → M5 Windows)

- Other subgraph nodes that call the same graph are not updated when one of them gets a `+` port. They show
  the mismatch warning with Sync ports.
- Wire drags on very large graphs (200 nodes at fit zoom) are slow inside xyflow.
- Copy-on-write seeding was only exercised on ext4 / WSL2, where it falls back to a plain copy.
- Not verified on macOS / Windows. A real Claude Code agent has not yet run the TypeScript compile
  procedure end to end; that is the first thing worth trying in this build.

### Test status

Typecheck clean. 5243 vitest (+1 skipped), 244 python and 143 Playwright tests are green (23 spec files, incl. the full artist
journey and the tutorial driven by the real mouse and keyboard).
