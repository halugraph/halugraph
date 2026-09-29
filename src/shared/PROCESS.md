# PROCESS.md — how work on the model library is done (`src/shared`)

Follows the repo-wide [`../../PROCESS.md`](../../PROCESS.md). [`README.md`](README.md) says what the library
does; [`AGENTS.md`](AGENTS.md) lists its hard rules. This file is the working loop, the testing techniques
that proved their worth here, and the review checklist.

## Loop for every change

1. **Spec check.** `docs/spec.md` §3 (formats) and the JSDoc in `types.ts` are binding. If behaviour must
   deviate, write it down (module header + README) and ask the spec owner to update `docs/spec.md`.
2. **Red.** Write the failing test in the module's sibling `*.test.ts`. Cover:
   - the happy path;
   - empty input;
   - unnamed ports and `#index` links;
   - self-loops;
   - duplicate ids;
   - dangling, one-sided and malformed links;
   - unicode;
   - every no-op, asserting `toBe(sameReference)`.

   Watch it fail for the right reason. A test that passes before the fix is a regression guard, not a
   reproduction.
3. **Green.** Implement it with the machinery described in `AGENTS.md`: `Draft` for graph ops, `YamlReader`
   for parsing, `coerce*` at JSON boundaries.
4. **Property.** If the change touches graph ops, add or extend a random op in `invariants.test.ts`. If a
   random sequence is unlikely to reach the corner you fixed, add a *targeted* op, the way
   `reviveDangling` makes dangling links resolve on purpose.
5. **Mutation check.** Temporarily undo the fix and confirm that the unit test **and** the property test
   fail. Then restore the fix. Keep a backup copy of the file in your scratch dir; never use git for this,
   because other engineers share the working tree.
6. **Verify.**
   ```bash
   npx vitest run src/shared                                                        # ≈ 6 s, all green
   npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep src/shared   # empty
   ```
7. **Docs.** Update the module header, `README.md` (behaviour, codes, test count) and `AGENTS.md` (rules),
   and hand the CHANGELOG / spec lines to the coordinator.

## Reproducing a property-test failure

Every randomized test uses `makeRng(seed)` from `testHelpers.ts`, never `Math.random`. Failure messages
name the seed and the op number (e.g. `seed 6 op #7 reviveDangling`). To reproduce, loop only over that
seed. For more detail, dump `serializeGraphYaml(before)`: YAML is the most readable form of a graph.

## Performance budgets

Graph ops run on every mouse gesture in the UI, so each op makes a constant number of passes over the
graph. Never loop over all links once per selected node; `settleLinks(ids)` takes a *set* for this reason.
Tests guard the budgets:

| what | budget | measured (thread CPU, best run) |
|---|---|---|
| `validateProject`, 50 graphs × 200 nodes | < 300 ms | ≈ 65 ms |
| `pasteNodes`, 50 wired nodes into 2000 nodes / 5000 wires | < 150 ms | ≈ 8 ms |

Measure a budget with `cpuMs(fn, { runs })` from `testHelpers.ts`: a JIT warm-up, then the best of `runs`
calls on this thread's CPU clock (`process.threadCpuUsage`, wall clock where the runtime lacks it). A single
`performance.now()` sample also counts the time the test spends descheduled. While the whole suite, e2e
and other engineers' runs shared the machine, the old wall-clock budgets failed about 1 run in 3 (validate
measured 306–625 ms); with `cpuMs` they failed none of 12 runs in the same load.

YAML parsing is dominated by the `yaml` library (≈ 0.6 µs per character), which is why the property tests
spend most of their time on the serialize → parse round-trip.

## Review checklist

These are the bug classes found in earlier reviews. Check each one when touching the matching code:

- **Dangling links that come alive.** An op that creates a node id or a port name (add, rename, paste,
  sync) can make an existing dangling link resolve. That link must be respelled canonically and must get
  its back-link, or the graph becomes asymmetric.
- **Order.** Fan-in order matters (`output.content`, `ui/layout` children). Re-targeted or replaced links
  keep their slot, on both the parent and the child side of an extraction.
- **JSON boundary.** Data that did not come from the YAML reader or from an op can be any shape: a request
  body, a clipboard payload, agent output. Pass it through `coerceGraphDoc` / `coerceNodeTypeDef` /
  `coerceVgFile`. The serializers already do.
- **Prototype keys.** Names end up as keys of plain-object records (`graphs[name]`, `positions[id]`).
  `__proto__` is reserved; use `getOwn` / `defineKey`; never read fields through the prototype chain.
- **Non-finite numbers.** NaN or Infinity in positions or offsets must never be stored; they would not
  survive a round-trip.
- **Round-trip with case-variant keys.** The reader matches known keys case-insensitively. When a known field
  is omitted and a case-variant of it sits in `extra`, the writer emits `field: null`, so the variant is not
  promoted to the field on the next load.
- **Quadratic loops.** Look for "for each id → scan the whole graph".
- **Assertions that cannot fail.** Every expectation must be able to fail. Check this with the mutation step.

## Review log

- **2026-09-28, adversarial review of M1.** Found and fixed, each with a failing test first:
  - `renameNode`, `addPort`, `renamePort`, `syncSubgraphPorts`, `addNode` and `pasteNodes` left a
    revived dangling link one-sided or non-canonical.
  - `extractSubgraph` reordered fan-in inside the child.
  - The serializers threw a `TypeError` on mistyped JSON. The new `coerce.ts` fixes this.
  - `moveNodes` and `createNode` stored NaN positions.
  - `copyNodes` copied dangling links, and `pasteNodes` kept links that do not resolve.
  - `pasteNodes` was O(pasted × links): 283 ms → 14 ms.
  - `__proto__` was accepted as a graph name or node id.
  - `position: null` produced a spurious warning.
  - A shadowed `Label`-style key was promoted to the field after the field was removed.

  The property test got targeted dangling-link revival, a check that the dangling count never grows, a
  cross-check against the validator, and a robustness test on messy hand-edited graphs.

- **2026-09-29, adversarial review of custom ports (M2).** Found and fixed in `customPorts.ts`, each with a
  failing test first:
  - `addWiredPort` threw the whole change away when the new port's name revived an old dangling link to
    the same peer (a drop on `+` silently did nothing).
  - (UI side, `src/ui/state/customPorts.ts`) generated names on subgraph nodes double-suffixed
    (`value_2_2` instead of `value_3`): `suggestPortName` must be given the called graph's interface too.

  The seeded invariants test now covers 27 op kinds (the custom-port ops included), plus seeded property
  tests for generated names and drops.
