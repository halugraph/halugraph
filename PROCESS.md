# PROCESS.md — how vibegraph is built

## Principles

* **Spec first.** `docs/spec.md` + `src/shared/{types,api}.ts` define the contracts before code is written,
  so independent parts (shared model, server, UI, client, templates) can be built in parallel.
* **TDD.** Red → green → refactor. Tests are the executable spec; aim for exhaustive edge-case coverage.
* **Parallel everything.** vitest runs files concurrently; Playwright runs fully parallel with one temp
  project + server per test; python tests are independent.
* **Integrate continuously.** After every milestone: full test suite, typecheck, build, a `wip/` build
  with a README describing what can be tried, and a git commit.

## Milestones

| # | milestone | contents |
|---|---|---|
| M0 | Scaffold & contracts | toolchain, configs, spec, shared types/api, repo docs |
| M1 | Headless core | shared model library, server (CLI/init/API/agent bridge/compiles/previews), python client, project templates & standard node library |
| M2 | Web UI | workbench shell, graph editor, inspector, panels, dialogs, notifications, node type editor, tutorial, docs |
| M3 | MCP transport | MCP server over the same agent bridge: stdio shim `tools/cmd/vibegraph-mcp` → unix socket, `.mcp.json` in the project template, tools/resources/prompts mirroring the CLI client (CLI stays) |
| M4 | Windows support | named-pipe/TCP transport, `.cmd` launchers, path/line-ending/atomic-write hardening, docs; verified on real Windows via WSL interop (Windows Node + Git + Python) |
| M5 | Integration | e2e suite incl. scripted fake agent loop (CLI and MCP), real-agent smoke test, polish |
| M6 | Review & hardening | multi-lens review (correctness, UX, security, docs), fixes, final docs, final wip |

## WIP builds

`npm run wip -- --notes <file.md>` builds everything and creates `wip/<YYYYMMDD-HHMMSS>/`:

```
wip/<ts>/README.md        what this build contains, how to run it, what to try, known gaps
wip/<ts>/vibegraph/       self-contained app: bin/, dist/, templates/, docs/ (no node_modules needed)
```

Run it with `node wip/<ts>/vibegraph/bin/vibegraph.js /path/to/some/project`.

## Definition of done (per feature)

1. Spec updated (if behaviour/contract changed).
2. Unit tests + (where user-visible) e2e test, all green in parallel runs.
3. `npm run typecheck` clean.
4. User docs updated (`docs/user/…`) when user-visible.
5. CHANGELOG.md entry.
