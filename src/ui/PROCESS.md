# PROCESS.md — how UI work is done (`src/ui`)

Follows the repo-wide [`../../PROCESS.md`](../../PROCESS.md); this adds what is specific to the UI.

## Loop for every change

1. **Spec check** — `docs/spec.md` §7 is binding. If you must deviate, say so (and update the spec
   through its owner).
2. **Red** — write the failing test next to the module (`Foo.tsx` → `Foo.test.tsx`). Cover: empty
   state, loading/error state, unicode + slashes + spaces in names, both themes where colors matter,
   keyboard paths (Enter/Esc/arrows), and races (in-flight requests, WS messages arriving mid-action).
3. **Green** — implement with the contracts in [`AGENTS.md`](AGENTS.md).
4. **Refactor** — small focused modules; pure logic in `*.ts` with unit tests, thin components.
5. **Verify**
   ```bash
   npx vitest run --project ui                                   # all UI tests (parallel, jsdom)
   npx tsc --noEmit -p tsconfig.json 2>&1 | grep src/ui          # must print nothing
   OUT=$(mktemp -d); npx vite build --outDir "$OUT"              # the build must not break
   node scripts/screenshots.mjs "$OUT-shots" --ui-dir "$OUT" --only '<your scenes>'   # look (dark + light)
   npx playwright test e2e/<your specs> --workers=3 --output <private dir>             # the real app
   rm -rf "$OUT" "$OUT-shots"
   ```
6. **Docs** — update `README.md` / `AGENTS.md` here when structure or contracts change, user docs in
   `docs/user/` when behaviour visible to artists changes, and add a CHANGELOG line.

## Visual checks

**`scripts/screenshots.mjs`** is the visual QA tool: `node scripts/screenshots.mjs <outDir> [--theme
dark|light|both] [--size 1600x1000,1280x800] [--ui-dir <build>] [--only <regex>] [--jobs <n>]`. It
builds the UI into a temp folder unless `--ui-dir` is given, starts a real server and temp project per
theme × size (in parallel), plays the agent with the project's python client and writes
`<outDir>/<theme>-<WxH>/<nn>-<scene>.png` (plus panel crops and `index.md`) — every panel, state and
tutorial step. It exits 1 when a scene failed (that scene gets a `*-FAILED.png`). Read the images in
both themes after any visual change and compare before / after. Emoji need a colour emoji font
(`fonts-noto-color-emoji`); boxes instead of ✨ are the machine, not the UI.

The older `test/mock-server.mjs` + `test/screenshots.mjs` (canned `/api/*` data, a few scenes) still
work without a server. For the real thing by hand: `npm run build` then
`node bin/vibegraph.js /tmp/some-project --ui-dir dist/ui`.

## Test patterns

* Store logic: `createAppStore({ api: makeFakeApi({...}), connectWs: () => fakeWs.conn, notify, validate, now })`
  — isolated, no network, controllable clock (see `state/store.test.ts`).
* Components: render inside `<ThemeProvider theme={createAppTheme('dark')}>`, drive with
  `@testing-library/user-event`, set store state with `useStore.setState(...)`.
* Commands: `registerBuiltinCommands()` + `runCommand(id)`; answer prompts through
  `useUi.getState().resolveLocalDialog(id, {action, text})`.
* Timers (toasts, debounces): `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync`.
* Workbench: the real dockview works in jsdom (`layout/Workbench.test.tsx`).

## Review checklist (from the M2 foundation review)

An adversarial review of the foundation found the bugs below; each now has a regression test. Check
new code for the same classes of problem before calling it done:

| class | what went wrong | where the test lives |
|---|---|---|
| malformed server data | a 200 `/api/all` with the wrong shape crashed `init()` and left the loading bar forever (no Retry) | `state/store.test.ts` › init, `state/guards.test.ts` |
| races | overlapping `refreshHistory()` calls let an older answer overwrite a newer one; file events between loading and the first WebSocket open were lost | store › websocket messages, `api/ws.test.ts` |
| fire-and-forget promises | toast buttons (`Reload`) swallowed failures as unhandled rejections | store › conflict toast actions |
| silent data loss | Save / Compile overwrote a doc that the agent had changed on disk without asking | `commands/builtin.test.ts` › conflict |
| keyboard layouts | the `event.code` fallback made Ctrl+Z on QWERTZ also match Ctrl+Y | `commands/registry.test.ts` |
| focus | quick open restored focus to the old element after opening an editor | `commands/CommandPalette.test.tsx` |
| a11y | duplicate dialog ids, no `aria-activedescendant`, every toast an assertive alert | `dialogs/MarkdownDialog.test.tsx`, palette, toasts |
| theme | a white hover overlay on the (white) light status bar | `layout/StatusBar.test.tsx` |
| unicode | `"İ".toLowerCase()` changes length and shifted fuzzy highlights | `commands/fuzzy.test.ts` |
| stale state | a reveal request was replayed on a much later mount; renamed docs kept diagnostics for the old file; the layout debounce dropped the last change on reload | `layout/Workbench.test.tsx`, store › rename |

The M2 panel, canvas and journey reviews added these classes:

| class | what went wrong | where the test lives |
|---|---|---|
| performance | 400 `+` handles dimmed with `opacity` made wire drags ~40 % slower; node bodies re-rendered on every drag frame | `editors/graph/graphStyles.test.ts`, `editors/graph/nodes/nodes.test.tsx` |
| undo granularity | a drag that paused mid-way became two undo steps (time-window coalescing) | `editors/graph` actions / e2e `graph-editor.spec.ts` |
| focus | the first click after a port menu was ignored (MUI restored focus to the menu anchor); Ctrl+Z did nothing right after quick open | e2e `graph-ports.spec.ts`, `nodetype.spec.ts` |
| hidden rows | the keyboard cursor row scrolled under a sticky header | e2e `explorer.spec.ts` / `library.spec.ts` (`elementFromPoint` at the row centre) |
| user colours | a node type `color: tomato` crashed the Inspector (MUI colour maths) | `components/cssColor.test.ts`, Inspector tests |
| names | `Main` → `main` deleted the file on case-insensitive disks | `state/names.test.ts`, Explorer tests |
| covered controls | success toasts covered the Compiles row actions and the tutorial card | `notifications/toastPlacement.test.ts`, e2e `compiles.spec.ts` |
| lost typing | Ctrl+S while typing in the Source view / a draft field saved the old text | `state/store.test.ts` (flushPendingEdits), `editors/graph/SourceView.test.tsx`, e2e `graph-editor.spec.ts` |

The M3 attachments-UI review (Inspector section, viewer, capture, uploads, cleanup, Problems) added:

| class | what went wrong | where the test lives |
|---|---|---|
| limits | a file over the upload limit was sent in full before the 413; now refused locally from `ProjectInfo.maxAttachmentBytes` (same message + hint) | `state/attachments.test.ts` › upload limit, e2e `attachments-flows.spec.ts` |
| cancel | a slow upload could not be stopped; now ✕ on the Inspector's uploading row and Cancel on the progress card (AbortController, no error toast) | `state/attachments.test.ts` › cancelling, `attachments/parts.test.tsx`, e2e `attachments-flows.spec.ts` |
| data loss | "Clean up unused attachments" deleted a file that an unsaved edit attached while its dialog was open, and files of uploads still running; now re-checked after confirming, and it waits for uploads | `attachments/actions.test.ts` |
| one sound at a time | the viewer's `<audio>/<video>` and the recorder's take played over the canvas / Inspector player; a recording captured a playing attachment — `attachments/exclusiveMedia.ts` | `attachments/Viewer.test.tsx`, `capture/capture.test.tsx`, e2e `attachments-flows.spec.ts` |
| focus | Alt+↑/↓ lost the focus (`CSS.escape` turns the U+0000 key separator into U+FFFD, so the selector never matched) — the next Ctrl+Z did nothing | `panels/inspector/AttachmentsSection.test.tsx`, e2e `attachments-flows.spec.ts` |
| dead ends | a missing file said "attach it again" with no way to; the sandboxed PDF frame is blank in Chromium with the fallback hidden in the title bar; attachment problems had no action | Inspector / viewer tests, `panels/problems/Problems.test.tsx`, e2e `attachments-flows.spec.ts` |
| layout | a pasted screenshot's sticky kept the default 260×140 (letterboxed); now sized from the image | `state/attachments.test.ts` › the sticky fits the picture |

The M3 canvas, sketch pad, finish and journey reviews added (the sketch pad's own checklist and log:
[`attachments/sketch/PROCESS.md`](attachments/sketch/PROCESS.md)):

| class | what went wrong | where the test lives |
|---|---|---|
| keys inside a canvas | `Enter` / `Space` on a node's paperclip or audio row ran *edit action* / quick-add — the canvas owns those keys, so controls inside nodes must win | `editors/graph/GraphCanvas.attachments.test.tsx` › keyboard on node controls |
| stale state | a screenshot pasted with several nodes selected pasted the nodes copied earlier (in-memory clipboard) | `GraphCanvas.attachments.test.tsx` › pasting files, e2e `graph-attachments.spec.ts` |
| modal keys | the project's Ctrl+S / F5 ran behind the sketch pad from its portaled popups and its margin; swapping the loading Dialog for the editor Dialog sent focus behind the pad — **portaled popups of a modal editor need `MODAL_KEYSCOPE_PROPS` on their own root; never swap one Dialog for another** | `attachments/sketch/SketchPad.test.tsx` › key scope, e2e `sketch-keys.spec.ts` |
| "prevented" ≠ "taken" | dockview cancels file drags over every dock panel without taking the files, so `defaultPrevented` cannot tell a drop target from dockview — targets **claim** drops (`claimFileDrop`), a window guard hints the rest | `attachments/fileDropGuard.test.ts`, e2e `attachments-finish.spec.ts` |
| focus | opening the **already active** graph from code re-renders its dockview panel: focus falls to `<body>` and no activation event fires — use `onEditorOpened`; a dialog opened from a menu item (Edit sketch) has no opener to return focus to — hand the keyboard to the canvas after it changed the graph | `editors/graph/GraphEditor.focus.test.tsx`, `SketchPad.test.tsx` › the keyboard after the pad closes, e2e `attachments-finish.spec.ts`, `attachments-journey.spec.ts` |
| untrusted files | a picture to draw over was parsed as a sketch (strict PNG CRC): a PNG browsers show failed to open, and saving replaced the picture | `attachments/sketch/session.test.ts` › openSketch, e2e `attachments-finish.spec.ts` |
| UI vs server | Problems showed fresh uploads as `unused-asset` until their attach landed, and called a file unused that the saved graph (and Undo) still used — while Clean up rightly kept it; UI-side project checks must follow pending gestures and the saved graphs | `state/attachments.test.ts` › files uploaded by a running gesture are pending / unused-asset follows the graph files, e2e `attachments-finish.spec.ts`, `attachments-journey.spec.ts` |
| one format | a 0.8 s sound read "0:00" in the Inspector and "0:01" on the canvas — one formatter (`attachments/duration.ts`) | `attachments/duration.test.ts`, e2e `attachments-finish.spec.ts` |
| dead ends | a missing sound still had a ▶ on the canvas that could only fail | `editors/graph/nodes/Attachments.test.tsx` › inline audio, e2e `attachments-finish.spec.ts` |

Questions to ask of every change: what if the server answers garbage or nothing? what if two of these
run at once? what if the user does this on a German / Russian keyboard, in the light theme, with a
screen reader, with only the keyboard? what happens to a promise nobody awaits? *(M3)* where does the
keyboard focus go when this closes? does a file dropped or pasted here reach the right node — and one
dropped elsewhere never leave the app? does the UI agree with the server about which files are used?

## Definition of done (UI)

All UI tests green in a parallel run · typecheck clean for `src/ui` · Vite build OK · screenshots
reviewed in both themes · keyboard reachable · no blocking modal without "Later"/Esc · docs updated.
