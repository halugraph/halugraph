# PROCESS.md — how template work is done (`templates/`)

Follows the repo-wide [`../PROCESS.md`](../PROCESS.md); this adds what is specific to the template.

## Loop for every change

1. **Spec check** — `docs/spec.md` §2–§4, §6, §8 are binding. Deviations go into the spec (through its
   owner) in the same change.
2. **Red** — write the failing test first:
   - runtime behaviour → `runtime.test.ts` (Node, stubbed browser APIs) or `runtime-dom.test.ts` (jsdom);
   - a new/changed shell command in `process/compile.md` → the `CMD` table in `compile-procedure.test.ts`;
   - structure/content rules (files, node types, graphs, doc consistency) → `templates.test.ts`;
   - anything the real `src/shared` or the spec tables decide (YAML diagnostics, validator findings,
     canonical format, resolution, subgraph interfaces, spec §3.4/§4/§4.3/§6.1/§6.2) → `seed.test.ts`.
   Cover empty and malformed input, unicode and spaces in paths, repeats (idempotency), timing
   (microtasks, frames, timers) and the browser realities (user activation, permissions denied).
3. **Green** — implement. Keep `vg-runtime.js` dependency-free and its API additive.
4. **Refactor** — then re-read what you changed **as its reader**: as a Claude Code agent that has only
   `AGENTS.md`, the procedures and a compile event; as an artist who never saw the code.
5. **Verify**
   ```bash
   npx vitest run templates/                     # all template tests (the slash excludes src/server/templates.test.ts)
   npx tsc --noEmit -p templates/tsconfig.json   # must print nothing
   ```
6. **Docs** — keep the pairs listed in `AGENTS.md` rule 7 in sync, update `README.md` here when the
   layout or the tests change, and add a CHANGELOG line.

## Content review checklist (before calling a change done)

- [ ] No contradiction between `project/AGENTS.md`, `process/*.md`, `tools/README.md`,
      `tools/doc/vibegraph-client.md`, the node texts and the spec (event table §6.2, client commands
      §6.1, server notifications §5.6, folders §8).
- [ ] Nothing the server already does is repeated by the agent (toasts on `compile done`, git commits).
- [ ] Every event outcome has an instruction: compile/cancel races (a compile cancelled while queued),
      `ask` answered / pending / cancelled, `wait` killed or failing, vibegraph stopped.
- [ ] Seeded graphs: `seed.test.ts` passes with no new `ALLOWED` entry (fix the content instead).
- [ ] Every command shown to the agent is runnable from the project root as written (tests cover this).
- [ ] Node texts: Web APIs named, data type per port, defaults and ranges, unwired/NaN/denied cases,
      what "done" means; no instance-specific behaviour.
- [ ] Examples: actions read like an artist wrote them; the comment explains the patch; layout is
      readable left → right.
- [ ] The runtime README documents every export and every behaviour a generated module relies on.

## Manual end-to-end check (when the procedure or the runtime changed a lot)

The automated tests cannot run a real Claude Code agent. Once the server exists:

```bash
vibegraph init /tmp/vg-manual --name "manual check" --description "templates smoke test"
vibegraph /tmp/vg-manual                  # opens the UI
cd /tmp/vg-manual && claude               # say: Read AGENTS.md and strictly follow it.
```

Compile `examples/hello-button`, then `examples/synth` (audio unlock on the first click, also on a
phone or with touch emulation), then change one action and compile again (incremental reuse in
`plan.md`). Note anything the agent misunderstood and fix the text that misled it.
