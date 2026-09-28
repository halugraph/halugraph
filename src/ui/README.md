# vibegraph web UI (`src/ui`)

The browser app of vibegraph: a VS Code-like workbench (dark by default, light theme toggle) in
which artists patch graphs, answer the agent's questions and watch compiles. Built by Vite from this
folder into `dist/ui`; the vibegraph server serves it at `/`.

Stack: React 19 · MUI 9 · dockview-react 8 (docking) · @xyflow/react 12 (graph canvas) · zustand 5
(state) · react-markdown + remark-gfm (dialogs, docs).

```
┌ MenuBar: logo · project · File Edit View Run Help ········· [Save●] [▶ Compile] [● Agent] [☀] [🔔] ┐
├ Workbench (dockview) ─────────────────────────────────────────────────────────────────────────────┤
│ Explorer | Library │ editors: Welcome, graph:<name>, node:<name>, docs:<page> │ Inspector          │
│                    │──────────────────────────────────────────────────────────│────────────────────│
│                    │ Problems | Agent | Compiles | History                    │ Preview            │
├ StatusBar: ● agent · ⟳ status 42% ······················ 2 questions · ⛔ 1 ⚠ 2 · a1b2c3d · preview ┤
```

## Folder map

| path | what |
|---|---|
| `main.tsx` | entry: CSS imports (dockview, xyflow), `bootstrap()`, render `<App/>` |
| `bootstrap.ts` | startup side effects: built-in commands, global keybindings, store `init()`, unsaved-changes guard, `window.__vibegraph` debug handle |
| `App.tsx` | shell: theme + global styles, MenuBar, loading/error banner, Workbench, StatusBar, overlays |
| `theme.ts` | MUI theme (VS Code Dark/Light Modern tokens in `theme.palette.vg`), `monoFont`, dockview theme + CSS variables |
| `api/client.ts` | typed REST client for every endpoint of `src/shared/api.ts` (`api`, `createApiClient`, `ApiRequestError`) |
| `api/ws.ts` | `/ws` client: typed dispatch, exponential-backoff reconnect |
| `state/store.ts` | **the** zustand store (spec §7.2): docs, dirty tracking, undo/redo, save/compile, server state, validation |
| `state/history.ts` | pure undo/redo + coalescing helpers |
| `state/workbench.ts` | `workbench.openGraph / openNodeType / openDocs / showPanel / revealNode / resetLayout / closeEditor` |
| `state/ui.ts` | local UI state: `notify()`, `showDialog()`, toasts, bell history, hidden ("Later") dialogs, theme mode, overlays |
| `state/selectors.ts` | derived data: busy, problems, presence, dialogs split, preview URL |
| `state/guards.ts` | runtime shape checks for server responses the store cannot survive malformed (`isAllResponse`) |
| `state/events.ts` | typed event bus: `revealNode`, `docRenamed`, `docRemoved`, `saved`, `compileRequested` |
| `layout/` | `Workbench.tsx` (dockview), `panels.tsx` (component registry), `panelIds.ts`, `placement.ts` (default layout / zones), `persistence.ts` (localStorage), `tabs.tsx`, `MenuBar.tsx`, `StatusBar.tsx` |
| `commands/` | `registry.ts` (commands + keybinding parse/match/format), `builtin.ts` (all global commands), `menus.ts`, `keybindings.ts` (global listener), `CommandPalette.tsx`, `QuickOpen.tsx`, `fuzzy.ts` |
| `dialogs/` | `DialogHost.tsx` (server + local dialogs, one at a time), `MarkdownDialog.tsx` |
| `notifications/` | `Toasts.tsx`, `NotificationBell.tsx`, `LevelIcon.tsx` |
| `components/` | `Markdown`, `Picker` (quick-pick list), `ErrorBoundary`, `Logo`, `time.ts` |
| `panels/`, `editors/`, `tutorial/`, `help/` | panels & editors (several are placeholders to be replaced — see `AGENTS.md`) |
| `test/` | vitest setup, fixtures (`makeFakeApi`, `makeFakeWs`, data factories), mock server + screenshot tool |

## How data flows

```
 REST (api/client.ts) ──▶ store.init(): GET /api/all + /api/history + /api/state
                            │
 WebSocket (api/ws.ts) ──▶ 'state' → store.server         'files' → reload clean docs / flag conflicts
                           'saved' → refresh history       'notification' → toast   'compile' → merge record
                            │
 components ◀── useStore(selector) ── actions: updateGraph/undo/redo/save/compile/answerDialog/…
```

* Every document keeps `doc` (in memory) and `base` (last known disk version); `dirty` = differs (or
  not on disk yet). Deletes and renames are pending until **Save** (one `POST /api/save` = one git commit).
* Undo/redo is per graph; edits sharing a `coalesce` key within 500 ms merge into one step. Edits that
  do not change the content (e.g. a 0 px "move") are ignored — no undo step, no re-render.
* `validation` = `validateProject(in-memory docs)` + YAML diagnostics, debounced 100 ms.
* External edits (the agent editing YAML): clean docs reload silently; dirty docs get `conflict: true`
  and a toast with **Reload / Keep mine**. Saving (or compiling, which saves first) while a doc is in
  conflict asks **Overwrite / Cancel** first, so the agent's version is never replaced silently.
* Loading: the WebSocket connects as soon as the docs are loaded; whenever it (re)connects after a gap
  the store reconciles everything with `/api/all`, so file events missed while offline are caught up.
  A malformed `/api/all` shows the error banner with **Retry** instead of hanging.

## Workbench

Default layout (spec §7.1): Explorer|Library left, editor area (Welcome) in the center with
Problems|Agent|Compiles|History below it, Inspector over Preview on the right. The layout is saved to
`localStorage["vibegraph.layout.v1"]` (debounced) and restored on load; an invalid/unknown layout falls
back to the default. **View → Reset layout** rebuilds it (open editors are kept).

Editor tabs: `graph:<name>`, `node:<name>`, `docs:<page>`; opening an open editor focuses it. Tabs show
a dirty dot (orange when the file changed on disk) that turns into a close button on hover;
middle-click closes. Panel tabs close via middle-click / right-click menu and reopen from **View**.

## Commands & shortcuts

All actions are commands (`commands/builtin.ts`) — the menus, the palette and the global keys use the
same registry. `Ctrl` means Cmd on macOS.

| keys | command |
|---|---|
| Ctrl+S / Ctrl+Shift+S | Save / Save with message… |
| F5 or Ctrl+Enter | Compile (saves first) |
| Ctrl+Shift+P or F1 | Command palette |
| Ctrl+P | Go to graph or node type (type `>` for commands) |
| Ctrl+N | New graph (browsers may reserve Ctrl+N — use File → New graph) |
| Ctrl+` · Ctrl+Shift+M | Agent panel · Problems panel |
| Ctrl+/ | Keyboard shortcuts |

While typing in a text field / CodeMirror only Ctrl+S, Ctrl+Shift+S, F5, Ctrl+Shift+P and F1 work.
Canvas keys (Delete, Ctrl+Z, Ctrl+C, …) belong to the focused graph editor, not the global listener.

Keyboard layouts: letters match the key *label* (`event.key`), so Ctrl+Z on a German keyboard is
Undo, never Ctrl+Y. The physical key (`event.code`) is only used when the label is not a Latin letter
(Cyrillic/Greek layouts, dead keys like `` ` ``, macOS Option characters, AZERTY digits). Browsers
reserve a few combinations (Chrome: Ctrl+N/T/W; Firefox: Ctrl+Shift+P) — use the menu or F1 there.

## Dialogs & notifications

* Agent/server dialogs (`server.dialogs`) are shown one at a time, oldest first, with a markdown body,
  optional text input and buttons (last = primary). **Later** (or Esc) postpones one into the status
  bar badge ("1 question") — work is never blocked.
* `showDialog({title, markdown, actions, input})` shows the same dialog locally and resolves with
  `{action, text}` (`action: ''` when dismissed).
* `notify(message, level, {title, actions})` → toast (bottom-right, max 5, auto-hide 6 s except
  errors, paused on hover) + the bell's history. Errors are announced to screen readers as alerts,
  everything else politely (`role="status"`). A failing command shows its error *and* the server's
  hint (e.g. "Start it again with: vibegraph <folder>").
* Quick open / command palette close first and then run the picked action, so an editor that
  focuses itself keeps the focus; other commands leave focus where it was (like VS Code).

## Develop

```bash
npm run dev                          # server + Vite dev server (proxy to the server)
npx vitest run src/ui                # UI tests (jsdom)
npx tsc --noEmit -p tsconfig.json    # typecheck
npx vite build --outDir /tmp/vg-ui   # production build check
node src/ui/test/screenshots.mjs /tmp/vg-ui /tmp/vg-shots   # eyeball the build (mock server)
```

See [`AGENTS.md`](AGENTS.md) for the rules and contracts when changing this folder and
[`PROCESS.md`](PROCESS.md) for the workflow.
