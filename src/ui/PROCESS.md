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

Questions to ask of every change: what if the server answers garbage or nothing? what if two of these
run at once? what if the user does this on a German / Russian keyboard, in the light theme, with a
screen reader, with only the keyboard? what happens to a promise nobody awaits?

## Definition of done (UI)

All UI tests green in a parallel run · typecheck clean for `src/ui` · Vite build OK · screenshots
reviewed in both themes · keyboard reachable · no blocking modal without "Later"/Esc · docs updated.
