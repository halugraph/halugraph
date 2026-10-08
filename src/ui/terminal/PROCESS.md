# How we work on the terminal UI

## Tests

```bash
npx vitest run src/ui/terminal                      # unit (jsdom, xterm + socket faked: fakeXterm.ts)
npx vitest run src/ui/layout src/ui/commands src/ui/help src/ui/api src/ui/panels/docs   # the glue
npx vite build --outDir <tmp>/ui && HALUGRAPH_E2E_UI_DIR=<tmp>/ui \
  npx playwright test e2e/terminal.spec.ts --workers=3 --output <tmp>/pw        # real server PTY
node scripts/win-test.mjs --key <key> --playwright -- npx playwright test e2e/terminal.spec.ts --workers=2 --reporter=line --output test-results-<key>
npx playwright test e2e/terminal-clipboard.spec.ts --output <tmp>/pw [--browser=firefox|webkit]   # the clipboard; WebKit needs a
                                                    # config without the Chromium flag --disable-audio-output
```

* Unit tests never load xterm or open sockets: `vi.mock('./loadXterm', …fakeXtermModule)` and the view's
  `connect` prop / `vi.mock('./connection', …makeFakeConnect())`. `FakeTerminal.parse()` processes writes
  like xterm does (asynchronously) and answers CPR / DA queries — the replay tests depend on that.
* jsdom lays nothing out: spy `HTMLElement.prototype.clientWidth/clientHeight` for the xterm host (a 0×0
  host is a hidden tab: never fitted, never focused).
* e2e commands are bash (Linux `$SHELL`; Windows Git Bash). Wait for output with `toContainText`, never
  sleeps; the ConPTY side is slow (`SLOW` timeouts). Blur the terminal before `page.reload()` (leaving the
  page with a focused terminal asks first).
* Check the bundle after touching imports: `npx vite build --outDir <tmp>` must keep `xtermBundle-*.js`
  as its own chunk and `grep -c xterm-helper-textarea <tmp>/assets/index-*.js` must print 0
  (`bundle.test.ts` checks the sources).

## Verifying keys in a real browser

Playwright's `keyboard.press` goes through CDP and skips the browser's own shortcuts, so it cannot tell
which keys a page may keep. Real X11 key events can: headed Chromium on WSLg (`DISPLAY=:0`) and XTEST
through `ctypes` (`libXtst.so.6`: `XTestFakeKeyEvent`, 60 ms between events so modifiers register).
Record the page's `keydown`s, `page.on('close')`, new pages and `dialog` events per chord. Results are
in README › Decisions; redo it when adding terminal keys.

The same works without WSLg: `xvfb-run -a -s "-screen 0 1920x1200x24" npx playwright test … --headed` and XTEST
against the Xvfb display — the mouse too (`XTestFakeMotionEvent`, `XTestFakeButtonEvent`; page → screen
coordinates: Firefox's `mozInnerScreenX/Y`), and the clipboard read back with a real Ctrl+V into a field. Headed
browsers on one display share its clipboard: one worker per display for clipboard tests. This is how the
"Ctrl+Shift+C doesn't copy" report was measured (README › Decisions).

## Visual check

`e2e/terminal.spec.ts` › *looks right in dark and light* writes `terminal-dark.png` /
`terminal-light.png` into its output folder — read both after UI changes (ANSI colours, status strip,
tab, contrast in light mode).

## Real use (e2e/terminal-real-use.spec.ts)

What an artist or the agent does with the tab, against a real PTY on Linux and real Windows: fast typing
(a checksum of 589 characters), a 2 MiB paste (300 KiB on Windows — ConPTY takes ~7 KB/s), vim / less
(alternate screen back afterwards; vim is `vim`, else a `vi` that is Vim — Ubuntu's vim-tiny —, as the session's
shell finds it, and the vim test is skipped, saying so, on a machine with neither), X10 mouse reporting, a 40-step splitter drag (debounced to 1–2 resize
messages), a reload during 700 KB of coloured output with queries in the replay, two browser tabs, Ctrl+C /
Ctrl+D (a nested `bash -i`: no race with a program start) / Ctrl+Z with an undoable edit in the editor, copy
+ menu paste, a server restart with the page kept open (stale token), screen reader mode + leaving with
Ctrl+`, and 50 terminals opened and closed (sockets, observers, listeners, `.xterm`, heap). Markers are
computed (`$((6*7))`) so the echoed command line never matches them; on Windows wait for the prompt after
Ctrl+C / Ctrl+Z before typing (the console flushes earlier input).

## Review log

- **2026-09-30, M5 ui-terminal adversarial review (key `review-ui-terminal`).** Item-by-item against the
  brief, on Linux and real Windows (Git Bash under ConPTY). Each fix test-first and mutation-checked
  (undo → red → restore). Findings:
  (1) **A paste over 1 MiB was lost**: the client sent it as one WebSocket frame, the server closes a
  connection whose frame exceeds 1 MiB → the paste vanished, the tab reconnected and replayed. Now
  `inputFrames` (≤ 256 KiB, cut between UTF-8 characters; seeded property test) — e2e: 2.1 MB arrives
  byte-exact (`wc -c`), the socket stays open.
  (2) **A restarted server broke terminals in open pages**: the page kept the old token, so Restart on an
  ended tab, New terminal and the launcher answered 403 until a reload. The api client now re-reads the
  server's page on a 403 of a terminal route, updates the meta tag and retries once (e2e: stop the server,
  start it on the same port, Restart works).
  (3) **`npm run dev` had no terminals** (Vite's index.html has no token): `scripts/viteTerminalToken.mjs`
  (serve-only, cached per backend pid, strict token format, warns once while the backend is down); the
  dev.mjs test now creates a terminal and talks to it through Vite's proxy (REST + WebSocket), on Linux and
  Windows.
  (4) **a11y**: xterm's rows are `aria-hidden` without its screen reader mode — screen reader users heard
  nothing. Screen reader mode (right-click menu + palette, live, remembered); e2e checks the accessibility
  tree and that Ctrl+` leaves to a real control in the previous panel.
  (5) Closed sessions stayed in the tab manager's `known` map forever (small leak) — forgotten now.
  Checked and sound: the lazy chunk (main bundle has no xterm; numbers in README), Ctrl+Shift+C with real
  X11 keys copies and does not open DevTools, real Ctrl+Shift+V pastes, no resize ping-pong with two tabs,
  a 40-step drag → 1 resize message, vim / less / mouse reporting, the replay gate under heavy output, no
  leaks after 50 terminals, dark / light screenshots (read). Windows-only behaviour the client cannot fix: slow
  pasted input (~7 KB/s into Git Bash whatever the client's framing or pacing — ConPTY / MSYS2 or the
  server's input path, not isolated; reported to pty-core), the first key after a resize sometimes lost
  (ConPTY / MSYS2), input typed before the prompt after Ctrl+C flushed (console semantics) — the e2e names
  the reason where it works around them.
