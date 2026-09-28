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
   npx vitest run src/ui                                         # all UI tests (parallel, jsdom)
   npx tsc --noEmit -p tsconfig.json 2>&1 | grep src/ui          # must print nothing
   OUT=$(mktemp -d); npx vite build --outDir "$OUT"              # the build must not break
   node src/ui/test/screenshots.mjs "$OUT" "$OUT-shots"          # look at the result (dark + light)
   rm -rf "$OUT" "$OUT-shots"
   ```
6. **Docs** — update `README.md` / `AGENTS.md` here when structure or contracts change, user docs in
   `docs/user/` when behaviour visible to artists changes, and add a CHANGELOG line.

## Visual checks

`test/mock-server.mjs` serves a UI build with canned `/api/*` data and one WebSocket `state` message
(scenarios: `basic`, `busy`, `dialog`, `empty`). `test/screenshots.mjs` drives it with Playwright
(chromium) and writes PNGs: dark, light, File menu, palette, open editors + toasts, busy status bar,
agent dialog, no-agent state. Use it after any visual change; compare before/after.

For the real thing: `npm run build` then `node bin/vibegraph.js /tmp/some-project --ui-dir <build>`.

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

Questions to ask of every change: what if the server answers garbage or nothing? what if two of these
run at once? what if the user does this on a German / Russian keyboard, in the light theme, with a
screen reader, with only the keyboard? what happens to a promise nobody awaits?

## Definition of done (UI)

All UI tests green in a parallel run · typecheck clean for `src/ui` · Vite build OK · screenshots
reviewed in both themes · keyboard reachable · no blocking modal without "Later"/Esc · docs updated.
