# src/ui/terminal — the integrated terminal (M5, spec §11)

Terminal tabs in the web UI: xterm.js (lazy-loaded) attached to a server PTY session. The server side
(PTY backends, sessions, replay buffer, token, `/ws/terminal/<id>`, `/api/terminals*`, `/api/agents/*`) is
`src/server/terminal/`; the agent launcher UI (which emits `openTerminal`) is `src/ui/launcher/`.

## Module map

| file | what |
|---|---|
| `terminals.ts` | **the tab manager** (no React). `installTerminals(api)` (called by `layout/Workbench.tsx` when dockview is ready): `ServerState.terminals` drives the `terminal:<id>` tabs (added without stealing focus; a vanished session's tab closes — except after a server restart, `project.pid` changed, when it stays **ended** with its output and a Restart button; stale tabs of a restored layout close silently on the first state), titles follow `TerminalInfo.title` through `displayTitle` (agents: "Claude Code" / "Codex" / *(OpenCode)* "OpenCode" until they set a title — `agentName(id)`, own keys only; an agent id this UI does not know, from a newer server, is a plain agent terminal titled "Agent" (or its own title), never a crash; a bare path — Git Bash's `MINGW64:/c/…/project`, an executable's path — shortened to its last segment; the tab's tooltip has the full title). `newTerminal({shell?})`, `launchAgentTerminal(agent, nextTo?, onAnswer?)` (`POST /api/agents/launch`; *(OpenCode)* `onAnswer` gets the server's answer — `firstPrompt: false` = launched without the first prompt); *(halugraph AI, spec §13.17)* a fourth argument `ai: {model?}` sends `ai: 'halugraph'` (and `aiModel`) — the request is unchanged without it —, and `restartTerminal` of a terminal with `TerminalInfo.ai: 'halugraph'` starts OpenCode with halugraph AI and the same model again, also from an ended tab, using the remembered info; the tab title "OpenCode · halugraph AI" comes from the server; `showTerminal(id)`, `toggleTerminal()` (Ctrl+`), `closeTerminal(id, {force?})` (asks while running, then `DELETE`), `restartTerminal(id)` (same shell / agent, same group, old session removed). The `openTerminal` UI event (`{}` / `{id}` / `{agent}`). A tab dockview closes by itself (Close all / others) is asked about afterwards — *Keep running* puts it back; a tab that is back at once (Reset layout: `onDefaultLayoutBuilt`, a drag between groups) is not asked about. `beforeunload` asks while a terminal has the keyboard (Ctrl+W cannot be captured). Unavailable terminals → the `terminal` placeholder tab. Focus requests (`onTerminalFocusRequest` / `takePendingTerminalFocus`), `useTerminalUi` (`ended`, `lastFocused`, `creating`), `newSessionSize()` (an open terminal's size, else estimated from the target group, else 80×24). A 403 on a page without the token names the fix (`NO_TOKEN_HINT`: open halugraph from the server's address). *(M7)* Once the cloud session ended (`cloud/session.ts`), no terminal or agent launch is requested (it would only fail): `refuseAfterSessionEnd()` shows the session dialog again instead, and the placeholder's *New terminal* is off. Closed sessions are forgotten once the server dropped them (`known`: no growth over many terminals). Screen reader mode: `useTerminalUi.screenReader`, `setTerminalScreenReader(on)` (live, every terminal, remembered in `localStorage` `halugraph.terminal.screenReader.v1`) |
| `TerminalView.tsx` | one tab: creates xterm + addons (fit, search, unicode11, web-links) and the socket once per session; **modal key scope** (`MODAL_KEYSCOPE_PROPS`) whose root `preventDefault`s the browser defaults of global keys xterm left alone; replay gate; reconnect replay → `term.reset()` first (the server replays its whole buffer); ResizeObserver → fit (never a 0×0 hidden tab) → `socket.resize` (debounced there); live theme; project-path link provider; right-click menu (Copy, Paste, Select all, Clear, Find…, Screen reader mode ✓, Restart, Close terminal); xterm's `screenReaderMode` follows `useTerminalUi.screenReader` live; Find box (Enter / Shift+Enter / Esc, "n of m"); status strip (shell / agent, Running · Connecting… · Reconnecting… · Exited with code N · Ended — the halugraph server restarted, Find, Restart, Close); `focusWhenVisible` (a just-activated tab is laid out a frame later); **clipboard**: Ctrl+Shift+C / the menu's Copy copy xterm's selection (a copy the browser refuses says so: `COPY_REFUSED`), a program's OSC 52 copy goes to the clipboard while this terminal has the keyboard and never from replayed output (a refused one says how to copy instead: `PROGRAM_COPY_REFUSED`), and in any-event mouse tracking a mouse move without a button is not reported while xterm has a selection (the report is user input, which would clear it); `macOptionClickForcesSelection` (Option+drag selects on macOS) |
| `TerminalPanel.tsx` | dockview glue: the `terminal` panel component (a session, or `TerminalPlaceholder`: *The terminal is not available* + the reason + `AgentConnectCard`, or a *New terminal* button) and the `terminal` tab component (icon, title, exited look, ✕ / middle-click through `closeTerminal`) |
| `connection.ts` | `connectTerminal({id, size, url?, WebSocketImpl?, backoff?})`: binary PTY frames both ways (strings UTF-8 encoded), JSON control frames (`parseControlMessage`), reconnect with backoff (`api/ws.ts` `backoffDelay`, token + URL re-read per attempt), stops for good after `exit`; input queued (≤ 64 KiB) until open; input goes out in frames of ≤ `MAX_INPUT_FRAME` (256 KiB) cut between UTF-8 characters (`inputFrames`) — the server closes a connection whose frame exceeds 1 MiB, which lost a big paste and replayed the screen; `resize` debounced 100 ms (`RESIZE_DEBOUNCE_MS`) and never equal to the size the server has (`noteServerSize` from state updates); *(M7)* after every close `sessionEndedByClose` (`cloud/session.ts`) decides whether the cloud session ended — 4503 at once; 4401 / 4403 and, on a hosted page, an attempt refused before it opened once the gateway's `GET /_/api/me` confirms — then the socket stops for good (no retry while it is asked), and any session end (a 401 elsewhere) closes every terminal socket — the status reads *Disconnected* |
| `replayGate.ts` | `ReplayGate`: drops xterm's `onData` from `replay start` until xterm has **parsed** everything written before `replay end` (`end(drain)` → `term.write('', done)`), so answers to terminal queries in replayed output never reach the shell |
| `osc52.ts` | `parseOsc52(payload)` → `{kind: 'write', text}` or `null`: OSC 52 (`<targets>;<base64>`), every target is the one browser clipboard; a query (`?`), a clear (empty), malformed base64 or more than `OSC52_MAX_BASE64` (8 MiB) is `null` — never answered, never empties the clipboard; UTF-8 decoded |
| `keys.ts` | `terminalKeyAction(e, {isMac, windowsShell, hasSelection})` → copy / paste / find / toggle / new / selectAll / shell (table in the module header) |
| `links.ts` | `findProjectLinks(line, {graphs, nodeTypes, root})` (graph / node type files of THIS project: relative, `./`, or absolute under the root, `/` or `\`, `:line:col` suffix; never snapshot paths or unknown names) and `columnMapper(cells)` (string offsets → 1-based cells, wide characters) |
| `theme.ts` | `terminalTheme(muiTheme)` (background `hlg.sidebar`, text `text.primary`, VS Code's ANSI palettes), `searchDecorations`, `TERMINAL_MIN_CONTRAST` (4.5: xterm fixes unreadable program colours) |
| `token.ts` | `readTerminalToken()` (`<meta name="halugraph-terminal-token">`), `terminalSocketUrl(id, token)` (*(M7)* under the page's base path, `api/base.ts`), `tokenFromHtml(html)`, `setTerminalToken(token)`. A restarted server has a new token while an open page keeps the old one: `api/client.ts` answers a 403 on a terminal route by reading `GET /` again (the server's page), putting its token into this page and retrying once |
| `touchInput.ts`, `gesture.ts` | *(spec §11.1 By touch)* `installTouch(host, term, handlers)`: fingers on the terminal; `TerminalGesture` decides, without a DOM, what a touch means (keys, scrolling, tap, hold) |
| `KeyRow.tsx`, `touchKeys.ts` | the key row and the paste dialog; the bytes of its keys (`keySequence`, `withCtrl`) |
| `screenText.ts` | the web link (also broken over lines) or the word at a cell: `webLinkAt`, `wordAt` |
| `loadXterm.ts`, `xtermBundle.ts` | the lazy chunk: `xtermBundle.ts` is the only module importing `@xterm/*` at run time; `loadXterm()` imports it dynamically (cached; a failed load is retried next time). `bundle.test.ts` guards it on the sources |
| `fakeXterm.ts` | **tests only**: `FakeTerminal` (asynchronous parse like xterm, answers CPR / DA queries), fake addons, `makeFakeConnect()` |

Elsewhere: `api/client.ts` (`listTerminals`, `createTerminal`, `deleteTerminal`, `agentsAvailable`,
`launchAgent` — with the token header; a 403 refreshes the token from the server's page and retries once),
`scripts/viteTerminalToken.mjs` (the dev server's page gets the backend's token — `npm run dev` terminals work), `layout/panelIds.ts` (`terminalPanelId`, `parseTerminalPanelId`,
`isTerminalPanelId`, `TERMINAL_PLACEHOLDER_ID`, `TERMINAL_COMPONENT`), `layout/placement.ts`
(`terminalPanelOptions`, `terminalPosition`, `needsAlwaysRenderer`, `onDefaultLayoutBuilt`),
`layout/persistence.ts` (saved layouts may hold terminal tabs), `layout/Workbench.tsx` (installs the
manager; a terminal tab's right-click *Close terminal*), `commands/builtin.ts` (`view.terminal` Ctrl+`,
`terminal.new` Ctrl+Shift+`, `terminal.screenReader` (palette only), Agent panel → Ctrl+Shift+Y), `help/shortcuts.ts` (`terminalKeys`).

## Contracts for other areas

* *(chat first)* Put a running terminal away without ending it: `detachTerminal(id)`; `showTerminal(id)` brings it back. Outside
  the full editor (`arrangementOf` of `state/view.ts`) the sync adds no tab by itself. `detachTerminals(api)` /
  `attachTerminals(api)` belong to `layout/arrange.ts`, which rebuilds the dock.
* *(terminal button)* `hideTerminals(group?)` / `showHiddenTerminals()`: the user's Hide and Show, which bring back the same terminals in the
  same order; `useTerminalUi.onScreen`. `HideTerminalButton.tsx` is the button of the tab strip (`layout/StripActions.tsx`) and the
  phone's top bar, `TerminalButton` in `layout/SimpleBar.tsx` the toggle. Showing activates no panel where it can: an editor that
  becomes active takes the keyboard.
* *(chat first)* `launchTerminal.ts` puts the terminal of an agent started outside the full editor away once the agent is
  connected (spec §11.1); the Agent panel starts it with `ensureLaunchTerminal()`, and `onLaunchTerminalGone(fn)` says when. It shows that terminal again after a reload (`openTerminalTab(id)`: a tab without the keyboard).
* Open a terminal from anywhere: `emitUiEvent('openTerminal', {})` (a shell), `{ agent: AgentCli }` (`claude` / `codex` / *(OpenCode)* `opencode`)
  (launch the agent — errors become a toast titled *Start Claude Code* / *Start Codex* / *Start OpenCode* — an id
  this UI does not know: *Start the agent* — with the server's install hint), `{ id }` (show that session;
  a toast when it ended). Or call `newTerminal()` / `launchAgentTerminal(agent)` / `showTerminal(id)`.
* Whether terminals work: `terminalAvailability(server)` → `{available, reason?}`.
* Tab hooks: the view root is `[data-tour="terminal:<id>"]` (a modal key scope), the xterm host
  `[data-terminal-id="<id>"]`, the placeholder `[data-tour="terminal"]`; `data-testid` `terminal-status`,
  `terminal-state`, `terminal-host`, `terminal-unavailable-reason`; the tab `.hlg-terminal-tab`.

## Decisions and measured facts

* **Keys** (verified with real X11 key events via XTEST in headed Chromium, see PROCESS.md): a page never
  gets Ctrl+W, Ctrl+Shift+W, Ctrl+T, Ctrl+N, Ctrl+Shift+N, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+PageUp /
  PageDown; it does get F5, F11, F12, Ctrl+R, Ctrl+Shift+R, Ctrl+L, Ctrl+P, Ctrl+Shift+I/J, Ctrl+D, Ctrl+F,
  Ctrl+H, Ctrl+J, Ctrl+K, Ctrl+U, Ctrl+O, Ctrl+`, Ctrl+Shift+`, Alt+letters. In the real app with a real
  terminal: F5 → `^[[15~` to the shell (no reload, no compile), Ctrl+P → `^P`, Ctrl+W → the browser's
  "Leave site?" (our `beforeunload`) and the page stays.
* Paste is the browser's own `paste` event (Ctrl+Shift+V, Shift+Insert, Cmd+V, Ctrl+V on a Windows server):
  no clipboard permission needed. The menu's Paste uses `navigator.clipboard.readText()` (may ask).
* Ctrl+` inside the terminal leaves it (back to the last other panel; a graph editor through
  `workbench.openGraph` so its canvas takes the keyboard) — VS Code hides the panel instead.
* xterm 6 renders with its DOM renderer (no canvas / WebGL addon). Bundle (review, `vite build`): the
  lazy `xtermBundle` chunk is 391.9 kB (102.4 kB gzip) + 3.9 kB CSS (1.0 kB gzip); the main bundle has no
  xterm code and grew by +63 kB raw / +20 kB gzip from M4 (2974.4 → 3037.6 kB; 935.2 → 955.5 kB gzip)
  for the terminal glue and the agent launcher together.
* **Real keys (review):** real Ctrl+Shift+C in headed Chromium copies the selection and does not open
  DevTools' inspector (the terminal cancels it); real Ctrl+Shift+V pastes (the browser's paste event).
* **"Ctrl+Shift+C doesn't copy" (2026-10-03, the owner):** the shell was never the problem — in a program that
  takes the mouse it was. Claude Code (2.1.288 on the owner's machine then; 2.1.294 behaves the same) chooses its full-screen renderer by itself
  (a fresh install, a server-side flag — both on there), which turns on any-event mouse tracking with SGR reports
  (1000 + 1002 + 1003 + 1006) and copies its own selection on select through OSC 52 (natively too — `wl-copy` /
  `xclip` / `xsel` or its own clipboard add-on — but only when not over SSH and the server's environment has a
  display: neither there, never in the cloud, and a native copy lands on the server's clipboard, not the browser's). xterm.js 6
  has no OSC 52 handler, so that copy was lost; a plain drag selects in the program, so xterm has no selection and
  Ctrl+Shift+C had nothing to copy; a Shift+drag did select in xterm, but the next mouse move was reported to the
  program — SGR reports count as user input, and xterm clears its selection on user input — so it was gone before
  Ctrl+Shift+C. Measured on the old build: page hooks show the key handler ran and cancelled the key with xterm's
  selection empty and no clipboard call; with real X11 input (XTEST, headed Firefox 155 and Chromium under Xvfb) the
  clipboard kept its old text, while the same steps in a plain shell copied. Not the cause: the
  browser — a page gets real Ctrl+Shift+C first in both, and cancelling it keeps DevTools closed (Firefox opens its
  Inspector only when the page does not cancel); the modifier keydowns do not clear a selection. Fixed by the OSC 52
  handler and by not reporting moves without a button while xterm has a selection (`e2e/terminal-clipboard.spec.ts`,
  with a small program that behaves like Claude Code's full-screen view).
* **Windows (ConPTY + Git Bash), measured in the review:** pasted input reaches the program at ~7 KB/s
  (256 KiB in ~35 s whatever the client's frame size or pacing — nothing is lost, it is just slow; cause
  not isolated: ConPTY / MSYS2 or the server's input path); the first key
  typed after a resize is sometimes lost (lost when typed 1 s after it, not at 0 / 0.3 / 3 s — also when a
  second browser tab with another size attaches); a Ctrl+C / Ctrl+Z arrives asynchronously and flushes
  the input typed before the new prompt. Ctrl+C / Ctrl+D / Ctrl+Z themselves work (status 130, EOF,
  job control).
* **Screen reader mode** is off by default (xterm then marks its rows `aria-hidden`); the right-click menu or
  the palette's *Toggle terminal screen reader mode* turns it on for every terminal (xterm's accessibility
  tree + live announcements). Tab goes to the shell (completion); Ctrl+` is the way out of the terminal.
* Two browser tabs on one session: the last size sent wins (both views follow it; no resize ping-pong).
* No leaks (review, e2e): 50 terminals opened and closed leave no terminal WebSockets, ResizeObservers,
  window / document listeners or `.xterm` elements; the heap grows ~18 KB per terminal after GC.
* A replayed query really produces garbage without the gate: with the gate removed, the e2e reload test
  types `;8R1;2c` into bash (mutation-checked).
