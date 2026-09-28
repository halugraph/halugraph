# AGENTS.md — working on the vibegraph codebase

You are working on **vibegraph itself** (the tool), not on a vibegraph *project*. (Projects get their own
AGENTS.md from `templates/project/AGENTS.md`.)

## Read first

1. `docs/spec.md` — the binding specification (formats, API, protocol, UI behaviour). If you change a
   contract, update the spec in the same change.
2. `src/shared/types.ts`, `src/shared/api.ts` — the typed contracts shared by server, UI and client.
3. `PROCESS.md` — how we work (TDD, parallel tests, milestones, wip builds).
4. `docs/architecture.md` — how the pieces fit.

## Repository map

| path | what |
|---|---|
| `src/shared/` | isomorphic model: types, YAML io, links, graph ops, validation, resolution (no Node/DOM deps) |
| `src/server/` | Node server + CLI: init, store, git, instance lock, HTTP API, WebSocket, agent bridge, compiles, previews |
| `src/ui/` | React web UI (MUI, dockview-react, @xyflow/react, zustand) built by Vite into `dist/ui` |
| `templates/project/` | files seeded into new projects (AGENTS.md, process/, tools/, nodes/, graphs/ …) |
| `templates/project/tools/cmd/vibegraph-client` | the python3 agent client (stdlib only) |
| `client/tests/` | python unittest suite for the client |
| `e2e/` | Playwright end-to-end tests (real server + real UI + fake agent) |
| `docs/` | spec, architecture, user docs (`docs/user/*.md`, bundled into the UI) |
| `scripts/` | build, dev, wip-build scripts |
| `wip/<timestamp>/` | work-in-progress builds for the user to try (each has a README.md) |

## Commands

```bash
npm test                 # vitest (node + ui projects), parallel
npx vitest run src/shared            # just one area
npm run test:py          # python client tests
npm run typecheck        # tsc --noEmit (TypeScript 7)
npm run build            # dist/ui (vite) + dist/server (esbuild bundle)
npm run test:e2e         # playwright (needs no prior build: fixtures build the UI to a temp dir)
npm run dev              # server (tsx) + vite dev server with proxy
npm run wip -- "notes"   # produce wip/<timestamp>/ with a README
```

## Rules

* **TDD.** Write the failing test first. Every module gets a sibling `*.test.ts(x)`; cover edge cases
  exhaustively (empty/malformed input, unicode, paths with spaces, concurrency, timeouts).
* Keep `src/shared` pure (no `node:*`, no DOM). Server code may use Node APIs; UI code must not.
* Never block the UI: long operations show progress but keep the app interactive.
* Mutating HTTP requests are JSON only; never add CORS.
* Don't add dependencies casually; if you must, say why in the commit message.
* Tests must be parallel-safe: temp dirs via `fs.mkdtemp(os.tmpdir())`, ephemeral ports (`--port 0`),
  `VIBEGRAPH_HOME` pointed at a temp dir, no shared global state.
* Keep docs current: README (user-facing overview), docs/user (how to use), docs/spec (contracts),
  CHANGELOG.md (what changed).
