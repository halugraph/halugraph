# AGENTS.md — working on the web UI (`src/ui`)

Read the repo-level [`../../AGENTS.md`](../../AGENTS.md) and `docs/spec.md` §7 first. This file is the
contract for everyone building on the UI foundation (graph editor, panels, tutorial, docs, …).

## Contracts you build on (don't re-invent them)

| need | use |
|---|---|
| project data, edits, save, compile, dialogs answers | `useStore` from `state/store.ts` (spec §7.2) |
| graph edits | `useStore.getState().updateGraph(name, fn, { coalesce?, history? })` with the pure ops from `src/shared` (`import { connect, moveNodes, … } from '../../shared'`) |
| drag / typing | pass a `coalesce` key (e.g. `move:<ids>`, `action:<nodeId>`) so a gesture is ONE undo step; never mutate docs |
| open editors / panels | `workbench` from `state/workbench.ts` (`openGraph`, `openNodeType`, `openDocs`, `showPanel`, `revealNode`, `resetLayout`, `closeEditor`) — calls are queued until the workbench is ready |
| center a node on reveal | `takePendingReveal(graph)` on mount **and** inside your `onUiEvent('revealNode', …)` handler (consumes it, so it is not replayed on a later mount; requests expire after `REVEAL_TTL_MS`) |
| keyboard focus | when your editor tab opens or becomes active, focus your canvas root (`tabIndex={0}`) — quick open / palette / reveal leave focus to you |
| toasts / prompts | `notify(message, level, { title, actions })` and `await showDialog({ title, markdown, actions, input })` from `state/ui.ts` |
| derived data | `state/selectors.ts` (`allProblems`, `problemCounts`, `isBusy`, `activeCompiles`, `currentCompile`, `presenceOf`, `latestPreviewUrl`, `splitDialogs`) |
| user actions with shortcuts | `registerCommand({ id, title, category, keys, run, when })` — never add your own global `keydown` listener |
| canvas-only keys (Delete, Ctrl+Z, Ctrl+C…) | handle them in the focused canvas element with `parseKeybinding` + `matchKeybinding(b, e, IS_MAC)` from `commands/registry.ts` (Cmd/Ctrl and keyboard-layout safe); the global listener ignores commands with `keyScope: 'canvas'` |
| fuzzy search (library, quick-add) | `fuzzyFilter(items, query, getText)` from `commands/fuzzy.ts` (+ `HighlightedText` from `components/Picker.tsx`); a `Picker` runs `onPick` after it closed (focus is back), so don't close it yourself |
| markdown | `<Markdown>{text}</Markdown>` from `components/Markdown.tsx` (GFM, safe links, no raw HTML) |
| REST not covered by the store | `api` from `api/client.ts` (typed, throws `ApiRequestError`) — prefer store actions |
| tutorial hooks | `onUiEvent('saved' | 'compileRequested', …)`, `data-tour` targets (below) |

Store facts worth knowing: `DocState` has `doc`, `base`, `dirty`, `conflict`, `onDisk`, `diagnostics`,
`file?`; graphs also `past/future/lastEdit`. Extra actions beyond the spec: `resolveConflict(kind,
name, 'reload'|'keep')`, `refreshHistory()`, `dispose()`; extra fields: `saving`, `vgBase`.
`createAppStore(deps)` builds an isolated store for tests.

Store behaviour you can rely on:

* `updateGraph` ignores edits whose result deep-equals the current doc (no undo step, same state
  object) — calling it on every pointer move is fine.
* Renames move the doc (with its undo history) to the new name, drop its YAML diagnostics (they
  describe the old file), rewrite references everywhere and emit `docRenamed` (tabs follow).
* `save()` / `compile()` never prompt. The **commands** (`file.save`, `file.saveWithMessage`,
  `run.compile`) ask before overwriting docs in `conflict` (`conflictedDocs()` in
  `commands/builtin.ts`) — call the commands (`runCommand`) from UI buttons, not the store directly.
* Actions that talk to the server reject with `ApiRequestError` (`status`, `body.error`, `hint`);
  `runCommand` turns a rejection into an error toast that includes the hint.

## Placeholders to replace (keep the export names + `data-tour` roots)

| file | export | root `data-tour` |
|---|---|---|
| `editors/graph/GraphEditor.tsx` | `GraphEditor({ name })` | `graph:<name>` |
| `editors/nodetype/NodeTypeEditor.tsx` | `NodeTypeEditor({ name })` | `node:<name>` |
| `panels/Explorer.tsx` … `panels/WelcomePanel.tsx` | `Explorer`, `Library`, `Inspector`, `Problems`, `AgentPanel`, `PreviewPanel`, `CompilesPanel`, `HistoryPanel`, `WelcomePanel` | the panel id (`explorer`, `library`, `inspector`, `problems`, `agent`, `preview`, `compiles`, `history`, `welcome`) |
| `panels/DocsPanel.tsx` | `DocsPanel({ page? })` | `docs:<page or index>` |
| `tutorial/index.tsx` | `startTutorial()`, `stopTutorial()`, `TutorialOverlay` | — (App mounts `TutorialOverlay` once) |
| `help/ShortcutsDialog.tsx` | `ShortcutsDialog`, `openShortcuts()` | — (working implementation; extend freely) |

They are already wired into the panel registry (`layout/panels.tsx`), the menus and commands — only
replace the file contents. `layout/panels.test.tsx` fails if a panel loses its `data-tour` root.
Other tour targets: `menubar`, `save-button`, `compile-button`, `statusbar`.

Panels render inside a frame that fills the dock area (flex column, `overflow: hidden`, sidebar or
editor background) and an error boundary — make your root `height: 100%` and scroll inside.

## Rules

* **TDD**: write the failing `*.test.tsx` next to your module first. Use `test/fixtures.ts`
  (`makeServerState`, `makeGraph`, `makeNode`, `makeAll`, `makeFakeApi`, `makeFakeWs`, …).
* Reset global state in `beforeEach`: `useStore.setState(initialState, true)` (capture
  `useStore.getState()` at module load), `resetUiForTests()`, `resetWorkbenchForTests()`,
  `__resetCommandsForTests()`. localStorage is cleared after each test by `test/setup.ts`.
* dockview renders fine in jsdom — render `<Workbench />` inside a `ThemeProvider` and use
  `getDockApi()` to inspect panels/groups (see `layout/Workbench.test.tsx`).
* No `any`; no `as` casts without a reason in a comment. JSDoc on exported functions.
* UI code must not import `node:*`. Relative imports, no extensions. `src/shared` is imported via
  `'../../shared'` (or deeper relative paths).
* Styling: use theme tokens (`bgcolor: 'vg.sidebar'`, `theme.palette.vg.border`, `monoFont`), compact
  sizes (12–13 px text, 22–30 px rows), `sx` only. Both themes must look right — check light mode.
* Never block the UI: long work shows progress (status bar / inline spinners), dialogs can be postponed.
* Zustand selectors must return stable values: select primitives or existing objects; wrap derived
  arrays in `useMemo` or `useShallow` (from `zustand/react/shallow`) to avoid render loops.
* Accessibility: every interactive element is reachable by keyboard and has a name; ids inside
  reusable components come from `useId()` (two dialogs / pickers can be open at once); lists with a
  moving selection use `aria-activedescendant` (see `Picker`); toasts use `role="alert"` for errors only.
* Colors that sit on the status bar / accent surfaces must work on *three* backgrounds: dark, light
  and busy (accent). Prefer theme tokens; see `statusHoverColor()` for the pattern.

## MUI 9 / library gotchas

* Removed in MUI 9: Box/Typography system props (`<Box display="flex">` → `sx`), `TextField`
  `InputProps/inputProps` (→ `slotProps.input / htmlInput`), `PaperProps`/`TransitionProps` on
  Dialog/Menu/Popover (→ `slotProps.paper / transition`), `Typography paragraph`, legacy `*Outline`
  icons (use `*Outlined`, e.g. `ErrorOutlined`, `CheckCircleOutlined`, `HelpOutlined`).
* dockview: import from `dockview-react` only (the CSS is imported once in `main.tsx`). The theme is
  `dockviewTheme(mode)`; colors come from CSS variables set in `theme.ts → dockviewGlobalStyles`.
  `onDidLayoutChange` fires in a **microtask** — in tests use `await act(async () => …)` before
  asserting on saved layouts.
* MUI `FocusTrap` (Dialog, Menu) reads `disableRestoreFocus` only when it opens; to move focus after a
  dialog closes, do it on the next tick (as `Picker` does) instead of toggling that prop.
* `@xyflow/react` CSS is imported once in `main.tsx` — don't import it again.
* react-markdown 10 has no `className` prop — wrap it (see `components/Markdown.tsx`).

## Debug / e2e handle

`window.__vibegraph = { store, ui, workbench, runCommand, notify }` is set by `bootstrap()` — e2e
tests and humans can drive the UI from the console (e.g. `__vibegraph.workbench.openGraph('main')`).
It is not a public API for projects.
