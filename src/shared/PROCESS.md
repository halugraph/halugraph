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
| `validateProject` with attachments: 50 graphs × 200 nodes × 2 attachments, 5000 assets | < 300 ms | ≈ 70 ms |

Measure a budget with `cpuMs(fn, { runs })` from `testHelpers.ts`: a JIT warm-up, then the best of `runs`
calls on this thread's CPU clock (`process.threadCpuUsage`, wall clock where the runtime lacks it). A single
`performance.now()` sample also counts the time the test spends descheduled. While the whole suite, e2e
and other engineers' runs shared the machine, the old wall-clock budgets failed about 1 run in 3 (validate
measured 306–625 ms); with `cpuMs` they failed none of 12 runs in the same load.
*(M4)* Thread CPU clocks step in whole ticks: 15–16 ms on Windows (GetThreadTimes), up to 4 ms on Linux.
So a measurement repeats `fn` until the clock advanced by at least 10 ticks (and ≥ 1 ms) and reports
the time per call. `fn` may run more often than `runs + 1` times and must tolerate that. One short call
used to read 0 on Windows, and the best of several runs could read one tick below the true cost.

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
  `coerceHlgFile`. The serializers already do.
- **Prototype keys.** Names end up as keys of plain-object records (`graphs[name]`, `positions[id]`).
  `__proto__` is reserved; use `getOwn` / `defineKey`; never read fields through the prototype chain.
- **Non-finite numbers.** NaN or Infinity in positions or offsets must never be stored; they would not
  survive a round-trip.
- **Round-trip with case-variant keys.** The reader matches known keys case-insensitively. When a known field
  is omitted and a case-variant of it sits in `extra`, the writer emits `field: null`, so the variant is not
  promoted to the field on the next load.
- **Quadratic loops.** Look for "for each id → scan the whole graph".
- **Assertions that cannot fail.** Every expectation must be able to fail. Check this with the mutation step.
- **Asset paths and names (M3).** A new way to write an attachment `file` must stay inside `isAssetPath`; test
  traversal (`..`, `\`, absolute, subfolders), control / format characters (NUL, RTL override, zero-width),
  look-alike slashes / dots, `%`-encoding and over-long names. `sanitizeAssetName` must stay idempotent
  (a cut can leave a short `.XYZ` tail that a second pass would read as an extension).
- **Attachment names.** Unique per node by `nameKey` (trimmed, NFC, ignoring case — the app runtime's
  `ctx.attachment` key; compare with it everywhere, never with a bare `toLowerCase`), one line, never empty,
  never `__proto__`; a rename that clashes is a no-op, not a silent `… 2`. Name batches with one `counters`
  map (thousands of same-named files must stay linear).
- **Untrusted text in messages.** Attachment names and files come from hand-editable YAML and reach the agent
  in diagnostics: JSON-quote them in messages.
- **What reaches the agent.** The resolver hands the agent only asset paths; `unusedAssets` feeds a delete, so
  it errs on the side of "used".

## Review log

- **2026-09-30, M4 (key `win-e2e`): `cpuMs` on a coarse clock.** The full Windows run failed
  "reports the best run": 3 M loop iterations (~10 ms) measured 0 ms. Measured clock steps:
  `process.threadCpuUsage` moves in 15 000–16 000 µs steps on Windows and 570–4 100 µs on Linux (tick-based
  accounting). Besides the false 0, best-of-N on whole ticks hid regressions: a 25 ms call read one
  15.6 ms tick on a lucky run and passed a 20 ms budget. Now each measurement repeats `fn` until
  ≥ 10 ticks, and the tick is measured once per clock. Tests use a virtual Windows-like clock
  (deterministic on every platform): 0.3 / 3 / 10 / 15 / 40 ms calls are read within 10 %, and a 25 ms call
  is never under 20 ms. A call that blocks (no CPU) ends a measurement after 5× that span of wall time.
  Mutation-checked: without the repeat, 2 tests are red; without the wall-time cap, the blocking test
  hangs for 60 s and fails. Every `cpuMs` budget passes on Linux and on real Windows (447 tests in the
  9 files that use it).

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

- **2026-09-30, node attachments (M3).** Test-first: `attachments.ts` (asset names / paths, kinds, MIME
  matching, the four attachment ops), YAML + coercion of `attachments` (nodes) and the attachment hint (node
  types), attachment validator codes, resolver file facts. The invariants test covers 31 op kinds and checks
  attachment lists after every op. Mutation-checked (18 mutations, each killed): the `..` rule of
  `isAssetPath`, Windows device names, the UTF-8 cap, the idempotence fix (a cut leaving a short `.XYZ` tail —
  the first run survived, a targeted test was added), case-insensitive uniqueness, the rename clash,
  `referencedAssets` filtering, `nodeTypeForMime` specificity, reading / writing / coercing attachments and
  hints, `missing-attachment`, embeds on non-compiled nodes, MIME from `assets/`, the resolver's MIME fill,
  empty lists omitted.

- **2026-09-30, adversarial review of M3 (shared).** Found and fixed, each with a failing test first and
  mutation-checked (13 mutations, each killed):
  - Names were unique by `toLowerCase` only, while the app runtime's `ctx.attachment` matches trimmed + NFC +
    lower case: `café` (NFC) and `cafe\u0301` (NFD) passed the validator but collided at runtime. `nameKey` is
    now that key, used by the ops, the reader, coerce and the validator (which had its own `toLowerCase`).
  - `Diagnostic.attachment` was not set: every attachment validator diagnostic (and every yaml diagnostic
    about a kept attachment item) now names the attachment.
  - The resolver handed the agent attachments with any `file` (`../../.ssh/id_rsa`); it now keeps asset paths
    only (the `invalid-attachment-path` diagnostic names the rest). The message no longer says "the agent
    opens these paths" (it read like an instruction) and JSON-quotes the file and name (a line break could
    forge a second message line).
  - `attachment-role-mismatch` warned on `application/octet-stream` (the server's "unknown") and on malformed
    MIME strings: now treated as unknown.
  - `nodeTypeForMime`: a catch-all accept (`*/*`) claimed every canvas drop, so node types could not accept
    any embed without stealing drops (the seeded `data/file` omits `*/*` for that reason and then warns on an
    embedded text file or PDF). A catch-all no longer claims a drop.
  - The reader / coerce kept multi-line names and derived a name that a LATER explicit name also used (a
    duplicate error the user never wrote); names are now one line and derived names avoid every explicit one.
  - Naming was quadratic: 4000 same-named bare items took ~6 s to read (a hand-edited file); now ~70 ms.
  - `sanitizeAssetName` was not idempotent when a cut left `-.x` before an extension-like tail (fuzz seed
    16083, a Thai mark after `.png`); it now repeats to the fixed point.
  - `unusedAssets` treated a file referenced in NFD / another case as unused (cleanup would delete a file
    macOS / Windows open); it is now conservative.
  - The validator threw on in-memory lists with holes (`null` items).
  The invariants suite now uses NFC/NFD, multi-line and U+2028 names and checks names with the runtime key.

- **2026-09-30, M3 finish (fix-platform).** `looseAssetKey` (the NFC + case comparison of `unusedAssets`) is
  exported so the server's cleanup / save decide "used" exactly like `unusedAssets`. `attachmentKind`: MIDI is
  `other` (the canvas showed a play button for a `.mid` that no browser plays; seen in the real UI after
  `.mid` drops started creating `data/file`). Both test-first, the kind fix mutation-checked.
