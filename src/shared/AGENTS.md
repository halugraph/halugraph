# AGENTS.md — working on src/shared

Read `README.md` in this folder first (what the library does), then the repo-level `AGENTS.md`,
`docs/spec.md` and `PROCESS.md`. This file lists the rules specific to the model library; the working
loop, property-testing techniques and the review checklist are in [`PROCESS.md`](PROCESS.md) here.

## Hard rules

1. **Pure and isomorphic.** No `node:*` modules, no DOM/`window`/`process`, no dependency other than
   `yaml`. Relative imports without extensions (`import { parseLink } from './links'`).
   `index.test.ts` enforces this.
2. **Contracts first.** `types.ts` and `api.ts` are shared with the server, the UI and the python client.
   Only make **additive** changes (new optional fields), and update `docs/spec.md` in the same change.
3. **Parsers never throw.** Any text (fuzzed, truncated, hostile) yields a best-effort value plus
   diagnostics. New failure modes get a documented `yaml-*` code (header of `yaml.ts` + `README.md`).
4. **Graph ops are immutable.** Never mutate the input (tests deep-freeze it). Return the input
   **reference** when nothing changed. Keep links symmetric and canonical (`normalizeGraph(result) === result`).
5. **Deterministic output.** No `Math.random`, no `Date.now`, no `localeCompare` in library code. Sort with
   `compareStrings`. Serialization output depends only on the data, never on property insertion order.
6. **Diagnostics are stable.** Ids follow the documented formats; every new validator code goes into the
   header of `validate.ts`, the README table/list and `docs/spec.md`.
7. **Round-trip.** `parse(serialize(x))` must deep-equal `x`. If you add a field, add it to:
   - `fields.ts` (known keys);
   - `coerce.ts`;
   - the reader and the writer;
   - the generators in `yaml.test.ts`, so the property tests cover it.
8. **JSON boundary.** Data that did not come from the YAML reader or from an op, such as request bodies,
   clipboard payloads or agent output, goes through `coerceGraphDoc` / `coerceNodeTypeDef` /
   `coerceHlgFile` before any other function sees it. The serializers do this themselves and never throw.
   Ops, the validator and the resolver assume well-formed data.
9. **No op adds a dangling link**, and a dangling link that starts to resolve becomes a real wire. When an
   op creates a node id or a port name, finish it with `settleLinks(ids)` (node level);
   `restructurePorts` does this for ports.
10. **Names are record keys.** `__proto__` is reserved by `isValidEntityName` / `isValidNodeId`. Read
    records with `getOwn` and build them with `defineKey`.
11. **One pass per op.** Ops run on every UI gesture. Never scan the whole graph once per id; the budgets
    and their tests are listed in `PROCESS.md`.
12. **Attachment files are paths someone opens** (spec §12). The agent reads them, the server copies them into
    compile snapshots and serves them. Anything that hands an attachment's `file` to I/O goes through
    `isAssetPath` first (`referencedAssets` does; the resolver leaves any other attachment out, so the agent
    never receives such a path). Never loosen `isAssetPath` or `sanitizeAssetName` without adding the attack
    to `attachments.test.ts`. Attachment names / files in diagnostic messages are JSON-quoted (hand-editable
    text), and attachment diagnostics set `Diagnostic.attachment` (the name).
13. **Attachments travel with their node.** Attachment lists are never stored empty (omit the field), names
    are one trimmed line, non-empty and unique per node by `nameKey` (trimmed, NFC, ignoring case — the app
    runtime's `ctx.attachment` key; never compare names with a bare `toLowerCase`). The normalization rules
    live once, in `attachmentRules.ts`, and are shared by the ops, `coerce.ts`, the YAML reader and the
    validator — change them there.
14. *(M4)* **One rule, every consumer.** Rules the server and the UI must apply identically live here once:
    names Windows cannot store (`nonPortableNameProblem` in `names.ts`: the server's store and the UI's
    `portableNameProblem`) and the user's terminal commands (`shellCommands.ts`: the UI's connect card and
    tutorial, the server's "Start your agent" / "Start it with" lines). Never re-implement one of them in
    `src/server` or `src/ui`. The user docs quote their output verbatim (`src/ui/panels/docs/windows.test.ts`):
    a changed command or message needs the matching `docs/user` change. *(M5)* The server's agent launcher
    quotes the line it types into a terminal (`claude "Read AGENTS.md and strictly follow it."`) with the same
    `quotePosix` / `quoteCmd` / `quotePowerShell`; `src/ui/panels/docs/terminal.test.ts` pins the docs to it.

## How to add a graph operation

1. Write the tests first in `graph.test.ts` (or the sibling test of the module you touch): the happy path,
   `#index` / unnamed ports, self-loops, and every no-op case asserting `toBe(sameReference)`.
2. Implement it with a `Draft` (`graphDraft.ts`):
   - read with `get`, and write through `edit` / `editAt`;
   - use `ensureLink` / `unlink` / `retarget` / `restructurePorts` / `settleLinks` instead of editing
     link strings by hand;
   - finish with `d.finish()`, which also gives you the same-reference no-op behaviour for free.
3. Add the op to the random op list in `invariants.test.ts` (31 op kinds today; bump the count there). The test asserts that every op kind is
   exercised and really changes a graph at least once. If random sequences rarely reach your corner,
   add a targeted op (see `reviveDangling`). Run the mutation check from `PROCESS.md`.
4. Export it from `graph.ts` (and it is then public via `index.ts`); add it to the list in `index.test.ts`.

## How to add a validator check

1. Test first in `validate.test.ts`: one positive and one negative case, severity, location (`node`,
   `port`), and that the id is deterministic.
2. Implement it in `validateGraphWith` (per graph) or `validateProject` (project level). Use `LinkIndex`
   for link resolution and `Analysis` for project facts (call graph, interfaces) — keep the 50 × 200
   node budget test green.
3. Document the code (see rule 6).

## Process (TDD)

See [`PROCESS.md`](PROCESS.md) for the full loop. In short:

* Red → green → property → mutation check → refactor. Run only this area while working:
  `npx vitest run src/shared` and
  `npx tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters 2>&1 | grep src/shared` (must be empty).
* Tests are parallel-safe by construction (pure functions, no files, no ports, no globals).
* Randomized tests use the seeded PRNG in `testHelpers.ts` (`makeRng(seed)`), never `Math.random`, so a
  failure message's seed reproduces it exactly.
* Done means: tests green, typecheck clean, README / spec updated when behaviour or contracts changed,
  CHANGELOG entry at the repo root.
