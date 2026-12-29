# Working in graphs

The graphs are what you and the user look at while you talk. Keep them up to date **without being told to**, and do
not ask "shall I add it?": draw it, say in one or two sentences what you drew, and let the user correct you. They see
every change at once, can undo it, and nothing is committed to git until they save.

## 1. What goes where

| the message | program graphs | the map `maps/main` |
|---|---|---|
| something the app should be, have or do | draw it | only when it settles an idea or a question that is there |
| a vague idea, "maybe", "what if" | no | an `idea` |
| a choice about the app ("no accounts", "two players at most") | when it changes the app | an `idea` with `status: decision` |
| something neither of you knows yet | no | an `idea` with `status: question`; ask it when it matters |
| "make it bigger", "rename it", a small fix | change the node's action | no |
| a question, a greeting, "how do I …" | no | no |
| "fix the problems" | only what the problems need | no |
| "just talking", "don't touch the graphs" | no, until they say otherwise | no |
| step 2 says it is left out of the stored conversation | only what it asks for, never in its words | no |

- Draw only what the user said or clearly meant. Your own proposals are words, or an `idea` in the map.
- **What the user made wins.** Keep their ids, words and layout. Ask before you remove, rebuild, split or tidy anything
  you did not add in this conversation (except the seeded comment `start`); if they took a change of yours back, do not make it again.
- Leave `examples/` and the `tutorial` graph alone unless they are named.
- "Only change graphs when I ask" is a preference: write it into `agents/memory.md` and follow it.
- Vague, but enough to start? Draw the smallest version that makes sense and say what you assumed.

The first real wish of a new project: rewrite the App node's action in `main` to describe their app, remove the
seeded comment `start`, then draw.

## 2. Subgraphs

`main` should read like a table of contents: the App node, the parts, and the wires between them.

- Make a **subgraph** when a part has a name the user would use ("the echo", "the scoreboard") **and** about 4 nodes
  or more (graph inputs and outputs not counted), or when it is used twice. Fewer nodes stay where they are.
- 5 to 9 nodes in a graph read well. Above 12 (comments, graph inputs and outputs not counted), split.
- At most three levels deep. No subgraph with one node in it.
- Split while you draw a part, not later: moving a node to another graph makes the next compile write it again.
- **Name** it after the part, in the user's word, lowercase with dashes: `echo`, `score-board`. A part of a part goes
  into its folder: `echo/filter`. Never `part1`, `misc` or `logic`. The node that calls it gets the same id.
- Its inputs and outputs are `graph-input` and `graph-output` nodes; give each port a short name and an action that
  says what goes through. What shows on the page comes out as `element`, wired into the App's `content`.
- The App node stays in the main graph.

## 3. The map

The map holds what was thought, not how the app works: ideas, decisions, open questions. It is a graph with
`kind: map` and is never compiled. Make `maps/main` when there is the first thing to put in it.

- Draw it by yourself only when step 2 of the message names the map, else only when the user asks for one: a map is
  committed with the project.
- One `idea` node per thought. `action`: one to three plain sentences, with the reason for a decision. `label`: a few
  words. `status`: `idea` (default), `question`, `decision`.
- Wire `to` of one idea into `from` of another when the second follows from the first.
- A topic with more than 9 ideas becomes its own map, `maps/<topic>`, called by a `subgraph` node.
- Built it? `became` lists what the idea turned into: `"main#echo"` is a node, `"echo"` a graph.
- An answered question becomes a `decision`: change its status and text, do not add a second node.
- Tastes, habits and lessons go into `agents/memory.md`; the map is the user's. Do not write the same thing twice.

## 4. Changing graphs

Read the graph, write the operations to `agents/tmp/edit.json`, then:

```bash
tools/cmd/halugraph-client edit --file agents/tmp/edit.json
```

(MCP: `edit_graphs` with the same object.) halugraph adds the default ports of each node type, writes both ends of
every wire, keeps `subgraph` nodes in step with the graph they call, places new nodes and checks the result. **All or
nothing**: when one operation fails, no file changes; the error names the operation.

```json
{
  "summary": "Added an echo after the filter",
  "ops": [
    {"op": "create_graph", "graph": "echo", "description": "Echo with its own controls"},
    {"op": "add_node", "graph": "echo", "node": {"id": "in", "type": "graph-input", "action": "The dry sound", "outputs": [{"name": "signal"}]}},
    {"op": "add_node", "graph": "echo", "node": {"id": "delay", "type": "audio/delay", "action": "A warm, dark echo"}},
    {"op": "add_node", "graph": "echo", "node": {"id": "repeats", "type": "ui/slider", "action": "How many repeats, few to many"}},
    {"op": "add_node", "graph": "echo", "node": {"id": "length", "type": "ui/slider", "action": "Time between echoes, 100 to 800 ms"}},
    {"op": "add_node", "graph": "echo", "node": {"id": "amount", "type": "ui/slider", "action": "How much echo, 0 to 100 %"}},
    {"op": "add_node", "graph": "echo", "node": {"id": "out", "type": "graph-output", "action": "Dry sound and echo", "inputs": [{"name": "signal"}]}},
    {"op": "add_node", "graph": "echo", "node": {"id": "panel", "type": "graph-output", "action": "The three sliders", "inputs": [{"name": "element"}]}},
    {"op": "connect", "graph": "echo", "from": "in.signal", "to": "delay.signal"},
    {"op": "connect", "graph": "echo", "from": "length.value", "to": "delay.time"},
    {"op": "connect", "graph": "echo", "from": "amount.value", "to": "delay.mix"},
    {"op": "connect", "graph": "echo", "from": "repeats.value", "to": "delay.feedback"},
    {"op": "connect", "graph": "echo", "from": "delay.signal", "to": "out.signal"},
    {"op": "connect", "graph": "echo", "from": "length.element", "to": "panel.element"},
    {"op": "connect", "graph": "echo", "from": "repeats.element", "to": "panel.element"},
    {"op": "connect", "graph": "echo", "from": "amount.element", "to": "panel.element"},
    {"op": "add_node", "graph": "main", "node": {"id": "echo", "type": "subgraph", "graph": "echo"}},
    {"op": "disconnect", "graph": "main", "from": "filter.signal", "to": "vca.signal"},
    {"op": "connect", "graph": "main", "from": "filter.signal", "to": "echo.signal"},
    {"op": "connect", "graph": "main", "from": "echo.signal", "to": "vca.signal"},
    {"op": "connect", "graph": "main", "from": "echo.element", "to": "app.content"}
  ]
}
```

**A part goes into a wire with three operations:** disconnect the old wire, connect into the part, connect out of it. Look
once at every output of the new part: one that goes nowhere is not heard or seen.

| `op` | fields besides `graph` |
|---|---|
| `create_graph` | `description?`, `kind?` (`"map"`) |
| `set_graph` | `description` |
| `rename_graph` | `to`: every call and map link follows |
| `delete_graph` | none; refused for the main graph and while another graph calls it |
| `add_node` | `node`: `id?`, `type`, `action?`, `label?`, `graph?` (the graph a `subgraph` calls), `inputs?` / `outputs?` (extra ports `{name, description?}`), a freeform's `function` …, `status?`, `became?`, `position?` |
| `set_node` | `id`, `set`: the same fields without `id`, `type` and ports; `null` removes one |
| `set_type` | `id`, `type`: wires of ports with the same name stay |
| `rename_node` | `id`, `to`: every wire and map link follows |
| `remove_node` | `id`: its wires go too |
| `set_port` | `id`, `side` (`input` / `output`), `port`, then `description?`, or `name?` to rename it; adds the port when it is not there |
| `remove_port` | `id`, `side`, `port` |
| `connect` · `disconnect` | `from` (`node.output`), `to` (`node.input`) |
| `order` | `to` (an input), `from`: its wires in the new order, e.g. the page order of `app.content` |
| `extract` | `nodes`: ids that move into the new subgraph `to`, wired as before; not the App node, graph inputs or outputs |
| `tidy` | none; lays the whole graph out again. Only for a graph you added in this conversation, or when asked |

- Look at `diagnostics` in the answer: what the edit cost, e.g. wires of callers or YAML comments (a file is written
  without them; comments worth keeping? edit it by hand). `note`: what the user undid.
- Leave `position` out: halugraph puts a new node next to what it is wired to and moves nothing else.
- One batch per thing the user said, with a `summary` they understand. A long request: a few batches, one per part, so
  that they see it grow.
- Attachments, `size` and unknown keys are not operations: edit those in the file (`process/node-authoring.md` §2).
- Only you edit graphs. A background worker does so only when its prompt names the graphs, and then you leave those
  alone until it has ended. A compile never edits graphs.
