# src/shared — the vibegraph model library

Pure, isomorphic TypeScript used by the **server**, the **web UI** and (through JSON) the **python agent
client**. It knows how graphs, node types and `.vg` files look, how to read and write them as YAML, how
to edit graphs safely, how to check them, and how to resolve a graph into the shape the AI agent
compiles from.

No Node APIs, no DOM, one runtime dependency (`yaml` v2). Everything is plain JSON-serializable data.

```ts
import { parseGraphYaml, connect, validateProject, resolveProjectGraph } from '../shared';
```

Working on this folder? Read [`AGENTS.md`](AGENTS.md) (rules) and [`PROCESS.md`](PROCESS.md) (loop,
property testing, review checklist) next.

## Module map

| file | what |
|---|---|
| `types.ts` | the data model contract (GraphDoc, GraphNode, Port, NodeTypeDef, Diagnostic, …) |
| `api.ts` | HTTP / WebSocket contract (request/response types) |
| `names.ts` | name rules: graph / node-type names, node ids, id suggestions, categories |
| `links.ts` | link strings `node.port` / `node.#index`: parse, format, resolve |
| `coerce.ts` | JSON boundary: untrusted JSON-like data → model types (same rules as the YAML reader) |
| `yaml.ts` | parse / serialize graphs, node types, `.vg` — never throws, reports diagnostics |
| `yamlRead.ts`, `yamlWrite.ts` | internal: tolerant AST reading, deterministic output styles |
| `fields.ts` | internal: known field names per format, in serialization order |
| `graph.ts` | immutable graph operations (public entry point; re-exports the three below) |
| `graphQuery.ts` | read-only queries: `findNode`, `getEdges`, `canConnect`, `graphInterface` |
| `graphClipboard.ts` | `copyNodes`, `pasteNodes`, `isClipboardData` |
| `graphExtract.ts` | `extractSubgraph` |
| `customPorts.ts` | custom (per-instance) ports, spec §7.3: `isCustomPort`, names / descriptions for new ports, the `+` handle ops |
| `graphDraft.ts` | internal: copy-on-write working copy that powers every op |
| `subgraphs.ts` | internal: project call graph (reachability, users, cycles, dependencies) |
| `validate.ts` | validator → `Diagnostic[]` |
| `resolve.ts` | resolved graphs for the agent |
| `util.ts` | `deepEqual`, own-property lookup, deterministic string compare |
| `testHelpers.ts` | test-only: seeded PRNG, fixture builders, invariant checker, `cpuMs` for performance budgets (not exported) |

## Names (`names.ts`)

* Graph / node-type names are slash paths without extension: segments match
  `^[A-Za-z0-9_][A-Za-z0-9_.-]*$`, no empty segments, and no `..` anywhere (`isValidEntityName`).
* Node ids match `^[A-Za-z_][A-Za-z0-9_-]*$` — never a dot, because dots separate node and port in links.
* `__proto__` is reserved (as a node id and as a name segment): it passes the regexes, but a plain-object
  record keyed by it (`graphs[name] = …`) would silently drop the entry.
* `suggestNodeId("ui/slider", ["slider1"])` → `slider2` (last segment, sanitized, smallest free number).
* `entityNameFromRelPath("synth\\voice.yml")` → `synth/voice`; other extensions → `null`.
* `defaultCategory("ui/x")` → `UI`, `"audio/x"` → `Audio`, `"my-stuff/x"` → `My Stuff`, root → `Core`.

## Links (`links.ts`)

A link is `<nodeId>.<portName>` or `<nodeId>.#<index>`. It is split at the **first** dot, so port names
may contain dots (`osc.a.b` → node `osc`, port `a.b`). `#<digits>` is an index; `#abc` is a name.

`formatLink` produces the **canonical** spelling: the port name when it resolves back to exactly that
port, otherwise `#index` — i.e. for unnamed ports, later duplicates of a name, names that look like
`#3`, and names with surrounding whitespace. Every formatted link round-trips through
`parseLink` + `resolvePortIndex`.

## JSON boundary (`coerce.ts`)

`coerceGraphDoc`, `coerceGraphNode`, `coerceNodeTypeDef` and `coerceVgFile` turn anything JSON-like (an
HTTP request body, a clipboard payload, agent output) into well-formed model data using the **same rules
as the YAML reader**:

* scalars are stringified (`action: 5` → `"5"`);
* `connection: "a.b"` becomes `["a.b"]`;
* a bare-string port becomes a named port, and `null` an unnamed one;
* non-finite positions are dropped;
* `extra` is kept only when it is a mapping, and its values are copied as JSON-like data, cut at
  `MAX_EXTRA_DEPTH` levels and at cycles.

Other unknown properties are ignored, because they may be UI state that must not reach the files. The
coercion never throws, returns fresh data, and is the identity on well-formed values. The serializers
coerce first, so `serializeGraphYaml(untrustedJson)` is safe, and `parseGraphYaml(serializeGraphYaml(x))`
is the canonical way to normalize input.

## File formats (`yaml.ts`)

Parsers take text and return `{ value, diagnostics }` and **never throw** (malformed YAML, wrong
top-level types, alias bombs, cyclic aliases, fuzzed input — all covered by tests).

Reading normalizes:

* `connection`: missing / `""` / `null` / a string / a list → always `string[]` (trimmed, empties
  dropped, de-duplicated, order kept).
* ports: missing → `[]`; a bare string `freq` → `{ name: "freq", connection: [] }`; `null` item → unnamed port.
* scalars in text fields keep their **exact source text** (`action: 0x10` → `"0x10"`, `1.0` → `"1.0"`).
* known keys match case-insensitively (`Action:`, `Inputs:`, `Function:`); if two spellings exist the exact
  lower-case one wins and the other is kept in `extra` with a `yaml-duplicate-key` warning.
* unknown keys are kept in `extra` at graph, node **and port** level and written back after known keys.
* `position` / `size` given as `null`, `~`, empty or `""` are simply absent. Node-type `inputs` / `outputs`
  given as `null` are omitted (no default ports); `""` is an empty list.

Writing is deterministic: fixed key order (see the header of `yaml.ts`), `name` + `connection` always
written for ports, one link as a plain string and several as a list, multi-line text as `|` block scalars
(trailing newlines preserved exactly), positions/sizes rounded to integers, no line folding. Strings a
YAML 1.1 reader (e.g. PyYAML) could misread — `yes`, `on`, `y`, `null`, `0x10`, `1_000`, `12:30`,
dates — are double-quoted. **Round-trip guarantee:** `parse(serialize(x))` deep-equals `x` (tested on
hundreds of generated graphs, node types and `.vg` files). This includes a case-variant key kept in
`extra`, e.g. `Label` next to a removed `label`. The writer then emits `label: null`, so the variant is not
promoted to the field on reload. Serializers coerce their input first and never throw.

YAML diagnostic codes (source `yaml`, id `yaml:<code>:<graph|nodeType|file>:<line>:<column>`):

| code | severity | meaning |
|---|---|---|
| `yaml-syntax` | error | the YAML parser rejected the text (tabs, unclosed quotes, duplicate keys, several documents, …) |
| `yaml-warning` | warning | the YAML parser warned (e.g. unknown tag) |
| `yaml-not-a-mapping` | error | the file is a list or a scalar instead of `key: value` pairs |
| `yaml-invalid-nodes` | error | `nodes` is not a list |
| `yaml-invalid-node` | error | an entry of `nodes` is not a mapping (skipped) |
| `yaml-invalid-ports` / `yaml-invalid-port` | error | `inputs` / `outputs` (or one entry) has the wrong shape |
| `yaml-invalid-connection` | error | `connection` is a mapping, or a list item is not a string |
| `yaml-invalid-field` | error | a text field holds a list / mapping (read as empty) |
| `yaml-invalid-position` | warning | `position` / `size` is not `{x, y}` / `{width, height}` numbers (ignored) |
| `yaml-duplicate-key` | warning | a known key appears twice with different case |
| `yaml-merge-key` | warning | a YAML 1.1 merge key `<<: *anchor` (unsupported in YAML 1.2; kept as the unknown key `<<`) |
| `yaml-unresolved-alias`, `yaml-cyclic-alias`, `yaml-too-complex` | error | alias problems / alias bombs |

## Graph operations (`graph.ts`)

Every op is **pure and immutable**: it returns a new `GraphDoc` sharing untouched nodes, never mutates
its input, and returns the **same reference** when nothing changed (invalid request or no-op) — so the
UI can cheaply detect no-ops and skip undo entries.

Invariants every op maintains. They are checked after each of 2500 random ops (27 op kinds) in
`invariants.test.ts`, and cross-checked against the validator:

* links are **symmetric** — both ends list each other;
* links are **canonical** — `normalizeGraph(result) === result`;
* node ids stay unique; no op adds a dangling link or a duplicate link string;
* a dangling link from a hand-edited file becomes a real wire (respelled canonically, with its back-link)
  as soon as the node or port it names appears (`addNode`, `renameNode`, `addPort`, `renamePort`,
  `syncSubgraphPorts`, `pasteNodes`);
* link order is preserved; re-targeted links keep their position (fan-in order into `output.content`
  survives `moveConnections` / `reconnectEdge` / `extractSubgraph`); new links are appended.

On messy hand-edited graphs (duplicate ids; one-sided, malformed or dangling links) no op throws or
mutates its input. This is also property-tested.

| op | notes |
|---|---|
| `createNode(type, def, opts)` | ports from the definition; special types per spec (graph-input → one output `in`, …) |
| `addNode`, `removeNodes`, `updateNode`, `moveNodes`, `renameNode` | peers are fixed up; `updateNode(…, {label: undefined})` removes the field; non-finite positions are ignored |
| `connect`, `disconnect`, `removeEdges`, `disconnectPort` | `connect` is idempotent and completes one-sided wires |
| `moveConnections(from, to)` | bulk rewire (Shift/right-drag); merges duplicate wires |
| `reconnectEdge(edge, newEnd)` | move one end of one wire |
| `addPort`, `removePort`, `renamePort`, `movePort` | peers' links are re-indexed / renamed automatically |
| `normalizeGraph` | repairs hand-edited files: back-links, stale spellings, duplicates (dangling links kept) |
| `graphInterface`, `syncSubgraphPorts` | subgraph interfaces; sync keeps wires by port name |
| `copyNodes`, `pasteNodes` | JSON clipboard; fresh ids; internal wires kept, external and dangling ones dropped; paste treats the payload as untrusted (coerced, unresolvable links dropped); ~15 ms for 50 nodes into 2000 |
| `extractSubgraph` | selection → new graph with graph-input/graph-output nodes + a `subgraph` node in the parent, link slots preserved on both sides; `graph-input`, `graph-output` and `output` nodes stay in the parent |
| `renameTypeReferences`, `renameGraphReferences` | for node-type / graph renames |
| `addDescribedPort`, `editPort`, `setPortDescription` | custom ports (`customPorts.ts`): add a port with name + description; rename + describe in one op; a live description field's raw text |
| `addWiredPort(graph, node, side, spec, wire)` | the drop on `+`: add a port AND wire it in ONE op — `connect` (new wire), `reconnect` (a re-assigned wire end), `move` (bulk rewire); an invalid wire adds nothing (same reference) |

## Custom ports (`customPorts.ts`)

A port is **defined** when the node type declares a port with that name on that side (the k-th port
with a name when the type declares it k times); every other port is **custom** — derived, never stored.
`declaredPorts(node, ctx)` is what a node declares: its node type, or for a `subgraph` node the called
graph's interface (so mirrored ports are defined). `customPortFlags` / `isCustomPort` answer per port;
comment / graph-input / graph-output ports are never custom and those types take no `+`
(`acceptsCustomPorts`).

* `suggestPortName(node, side, base?)` — the first free `in1`, `in2` … / `out1` …; or `base` (trimmed, one
  line, `#3` → `3`) made unique on that side with `_2`, `_3` …; never `__proto__`; a link naming it always
  resolves back to it (property-tested).
* `describeGeneratedPort(side, peer | peers)` — the peer port's own description, else its type's
  description of that port, else “Receives `value` from slider1 (ui/slider).” / “Sends to `frequency`
  of osc1 (audio/oscillator).”; several peers (bulk rewire) are listed in one sentence.
* `generatedPortSpec(graph, node, side, wire, declaredOf)` — the name + description a drop on `+` gets
  (named after the peer port — the fixed end of a re-assigned wire, the picked-up port of a bulk
  rewire — or the peer node's id when unnamed); null when the wire cannot be applied.

Resolved graphs mark custom ports with `custom: true` (`ResolvedPort`, additive) and keep their
descriptions — what the agent implements them from.

## Validation (`validate.ts`)

`validateProject(ctx)` returns every problem, sorted errors → warnings → info, then by graph / node type,
then node. Ids are deterministic (`validator:<code>:<graph|nodeType>:<node>:<side><index>`, with `:2`, `:3`
for repeats) so the UI can diff lists. `validateGraph(graph, name, ctx)` validates an unsaved in-memory
version of one graph against the rest of the project. The full list of codes is in the header of
`validate.ts`. Budget: 50 graphs × 200 nodes validate in well under 300 ms (≈ 80 ms measured).

## Resolution (`resolve.ts`)

`resolveProjectGraph(name, ctx)` is what the agent compiles from: every node with its inlined node type
`definition` (freeform nodes: built from the node's own fields; unknown types: `null`) and its custom
ports marked `custom: true` (spec §7.3), edges, the
interface, transitive subgraph `dependencies` (depth-first, unique) and each dependency resolved in
`subgraphs`. Cycles are cut; unknown graphs throw `unknown graph: <name>`.

## Tests

```bash
npx vitest run src/shared          # ~770 tests, ≈ 6 s
```

There is one sibling `*.test.ts` per module, plus:

* `invariants.test.ts` — seeded random op sequences, including a targeted op that revives dangling links,
  plus the messy-graph robustness test;
* `coerce.test.ts` — fuzzes the JSON boundary;
* `index.test.ts` — the public API surface, no leaked internals, and a purity guard (no `node:*`, no DOM,
  only `yaml` as a dependency).

See `PROCESS.md` for the mutation check that keeps these tests honest.
