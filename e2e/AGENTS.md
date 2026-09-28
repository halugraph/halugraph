# AGENTS.md — working on e2e/

Read [`README.md`](README.md) (running, the `vg` fixture, how to write tests) and the repo-level
[`AGENTS.md`](../AGENTS.md) first. The contract under test is [`docs/spec.md`](../docs/spec.md) (§5–§7, §9).

## Rules

1. **One world per test.** Always go through the `vg` fixture (or `startProject()`): temp project, temp
   `VIBEGRAPH_HOME`, deterministic git, `--port 0`. Never a fixed port, path or the real `~/.vibegraph`.
2. **Real pieces only.** Real server process from source, the real UI build from `global-setup.ts`, the
   project's real python client. Do not mock the API in e2e tests (that is what `src/ui` unit tests do).
3. **The agent is scripted through the client.** Anything an agent does goes through `vg.client([...])`;
   UI behaviour is asserted in the page. `vg.api` is only for setup that is not under test.
4. **Stable selectors.** `data-tour` hooks and accessible roles / text; no MUI / dockview class names.
5. **No sleeps.** Web-first assertions (`toBeVisible`, `toHaveText`) and `expect.poll`.
6. **Keep the fixture contract.** `project.ts` parses `vibegraph: listening on <url>` — if the CLI output
   changes, change both (and spec §5.1) together. Changes to the fixture's API go into the README table.
   Harness logic lives in `project.ts` (no Playwright import) and is tested by
   `src/server/e2e-project.test.ts`; `fixtures.ts` only wires it into Playwright.
7. **Parallel by default.** `fullyParallel: true` — tests must not depend on each other or on order.
8. **Never leak a process.** Anything the harness spawns is killed on every failure path (start timeout,
   early exit, test failure) and its temp folder removed — a leaked server outlives the Playwright worker.
   Add a failing case to `e2e-project.test.ts` before changing that code.
