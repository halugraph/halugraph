# Tutorial (`src/ui/tutorial`)

Two chapters of spec §7.8 on one engine, one controller and one progress key: **`chat`**, the guide in the conversation (Help → Tutorial;
`chatSteps.ts`, shown by `panels/agent/GuideCard.tsx`), and **`tour`**, the hands-on tour (Help → Hands-on tour).

**The guide** is fixed text and says so. It never sends a message, makes a graph or starts an agent; a chip only writes into the
message box (`composer.suggest`). It starts by itself for a new project in the simple view when no progress is stored, and moves on with
what the project shows (`GuideFacts`): a message, a connected agent, a build. Steps with `skipIfMet` are not shown when met already.
`chatResumeStart` decides where a reload or a start goes on.

**The tour** is the 13-step, dismissible one. It never touches the user's graphs: it patches a scratch
graph **`tutorial`** (created with an App node `app` when missing, opened on start) and at the end
offers **Keep the tutorial graph** / **Delete it**. The scratch graph is recognized by its description
(`SCRATCH_DESCRIPTION`); when the user has a graph of their own called `tutorial` (any letter case)
the tour patches in `tutorial-2` (`-3`, …) instead (`scratchGraphName`).

The overlay is **non-blocking**: a dimming SVG mask with rounded cutouts around the step's targets
(`pointer-events: none` — everything stays clickable) and a popover card next to the first target
(title, markdown body, `3 / 13`, progress dots, Back / Next, "Do it to continue" + **Do it for me** +
**Skip this step**, collapse, ✕). A first visit in the full editor shows a small invitation card at the bottom centre
(**Show me** starts the guide / **Not now**).

## Files

| file | what |
|---|---|
| `engine.ts` | **pure**: step model (`TutorialStep`), progress persistence (`readProgress` / `writeProgress`), the reducer `transition(state, action, steps, env) → { state, effects }`, `resumeIndex` |
| `chatSteps.ts` | the guide: `CHAT_STEPS`, `guideCard(step, facts)` (what the card shows now, from the project, the agent and its terminal: `GuideFacts`), `stepNumber`, `chatResumeStart`; *(mobile first)* `screen` = the phone's screen a step speaks of, where its card stands (`PhoneGuide`) |
| `steps.ts` | the 13 steps of the tour: text, targets, `onEnter`, requirements, "Do it for me", card actions |
| `checks.ts` | **pure** graph predicates and edits for the scratch graph (`hasWire`, `labelHasAction`, `addTutorialNode`, `wirePorts`, …) |
| `scratch.ts` | the scratch graph in the store: `ensureTutorialGraph`, `deleteTutorialGraph`, `discardUntouchedTutorialGraph` |
| `controller.ts` | runs the engine against the app: `useTutorial` (zustand; `chapter`), `startChatTutorial`, `startTutorial`, `stopTutorial` (after a guide started in the full editor: back there), `bootTutorial` (resume / invitation / Esc command), step navigation |
| `geometry.ts` | **pure** layout: cutouts (`padRect`) and card placement (`placeCard`: beside the target without covering any target or keep-clear node, else the corner — of the screen or inside the largest target — covering the least; `keep` holds the current spot while it is still as good, so the card does not jump; centered without a target) |
| `targets.ts` | DOM lookups: `data-tour` hooks, a node inside a graph editor (`[data-id]`), a Library row (`libraryItem`: `[data-item="e:<section>:<type>"]`, first visible), the Inspector's action field, visible (clipped) rects, `revealInScroller` |
| `useTargetRects.ts` | tracks target rects (ResizeObserver, MutationObserver, scroll/resize/wheel, dockview layout, store changes; rAF-throttled) |
| `holdFocus.ts` | keep the keyboard on a card while the change it caused moves the focus |
| `TutorialOverlay.tsx` | the tour's spotlight + card, and the invitation (mounted once by `App`; in the phone form `ChatLayout` shows `<Invitation inChat />` instead) |
| `index.tsx` | public exports: `startChatTutorial`, `startTutorial`, `stopTutorial`, `TutorialOverlay`, `useTutorial` |
| `testing.ts` | test helpers (a loaded project in the store) — not used by app code |

## Behaviour

* **Requirements** (`advanceWhen(state, events, ctx)` or a `checklist`) are re-evaluated on every
  store change and on the UI events `saved` / `compileRequested`. When one becomes met the card shows
  its `doneText` and moves on after `ADVANCE_DELAY_MS`; undoing during that pause cancels it. A step
  already met when entered only enables Next. Completed steps stay completed for Back / Next.
* **Progress** is persisted in `localStorage["halugraph.tutorial.v1"]`: `done`, `dismissed` or the id
  of the current step. A reload resumes there — rewinding to the first graph step whose result is
  gone (the unsaved scratch graph is lost with the page). An unknown id invites again.
* **Where to look**: the add steps ring the Library, the canvas **and the type's row in the Library**
  (scrolled into view once — `reveal`); the canvas steps (wire, write the action, wire the App) fit
  the canvas when one of the scratch graph's nodes is cut off by its edge (`graph.fitView`); the
  card never covers the scratch graph's nodes when it can help it (`keepClear`).
* **Esc** dismisses without asking (registered command `help.stopTutorial`, key `Escape`, hidden from
  the palette). It is enabled only while the tutorial runs and focus is not in a text field, a
  dialog / menu / list, or an editor (the canvas uses Esc itself). ✕ and "No thanks" do the same.
  Dismissing before anything was patched removes the untouched scratch graph again.
* **Help → Tutorial** (`help.tutorial`) starts the guide at the step the project is at, **Help → Hands-on tour** (`help.tour`) the tour
  from step 1, at any time.
* **Focus**: starting moves focus into the card; navigating with the card's buttons keeps it there
  even when entering a step opens an editor that focuses its canvas. A silent resume never steals focus.
* `prefers-reduced-motion` turns off the transitions and pulses.
* *(M5)* **Step 10 (connect the agent)** points at the Agent panel, whose agent launcher
  (`src/ui/launcher/`) starts Claude Code or Codex in a terminal tab; **Do it for me** starts the
  remembered agent (`quickStartAgent({ explain: true })`: else the first one found; already running in a
  tab → shows it; missing / outdated / Manual → the Agent panel shows how, and a notification says why —
  never a click that seems to do nothing). The text explains the one-time trust question (it is their
  project, so yes; the exact words are in the launcher). When the server cannot open terminals (`ProjectInfo.terminal.available` false) the
  step shows the manual commands with Copy command / Copy prompt (and the Windows shell links) as before.
  *(M6)* The step advances on `server.agent.connected`, so an agent connecting via MCP (spec §6.5) completes
  it like one on the command-line client; the step text does not mention the transport (the Agent panel
  it points at does: *Connected via MCP*).

## Contracts it relies on

`data-tour` hooks: `explorer`, `library`, `graph:<name>`, `inspector`, `inspector-action`, `agent`,
`problems`, `preview`, `statusbar`, `save-button`, `compile-button`; xyflow's `.react-flow` pane and
`.react-flow__node[data-id]` on canvas nodes; the Library rows' `data-item="e:<section>:<type>"`;
`workbench.openGraph / showPanel / openDocs`; the commands `run.compileActive`, `graph.fitView`,
`help.tutorial` and `help.tour`; store `createGraph / updateGraph / deleteGraph / save / setSelection / setActiveGraph`.
While a card is shown, the overlay publishes the card and spotlight rects as `useUi.toastAvoid`; the toast
stack moves to a free corner so it never hides what the step points at (notifications/toastPlacement.ts).

## Adding or changing a step

Edit `steps.ts` (the tour) or `chatSteps.ts` (the guide). A step needs a unique `id` (persisted — renaming one sends users in the middle of it
back to the invitation; never `done` / `dismissed`, the reserved progress values), a `title` and a
markdown `body`. Optional: `target` (a `data-tour` id, several, or a function), `keepClear`,
`reveal` / `revealTarget`, `holdWhileTyping`, `placement`, `onEnter` (show what the step talks about), `advanceWhen` / `checklist`
(+ `allowNext` when the requirement is optional), `autoAdvance: false`, `rewindOnResume` (graph steps),
`hint`, `doneText`, `doIt` (**Do it for me**), `actions` (buttons / links; `finish: true` ends the tour).
Keep the e2e walks (`e2e/tutorial.spec.ts`, `e2e/tutorial-real.spec.ts`) in sync.

## Tests

```bash
npx vitest run src/ui/tutorial                       # engine, checks, geometry, controller, overlay (jsdom)
npx playwright test e2e/tutorial.spec.ts e2e/tutorial-real.spec.ts --workers=3 --output <private dir>
```

`e2e/chat-first.spec.ts` walks through the guide. `tutorial.spec.ts` drives the graph steps through the store (invitation, resume, Esc, Do it for me,
Delete it, laptop placement); `tutorial-real.spec.ts` does the whole walk with the real Library,
canvas, Inspector and keyboard and a scripted agent, at 1600×1000 and 1280×760. The e2e fixture
dismisses the first-visit invitation by default; specs about it declare
`test.use({ tutorialInvitation: true })` (see `e2e/README.md`).
