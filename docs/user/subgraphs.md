# Subgraphs

A **subgraph** is a graph used as a node inside another graph — like an abstraction in Pd or a
module in VVVV (the special node types are introduced in [Concepts](concepts.md#special-nodes)). Build a synth voice once, then drop in as many voices as you like; each one is an
independent copy with its own state.

## How a graph gets inputs and outputs

A graph becomes usable as a node through two special node types:

* **`graph-input`** — its port becomes an **input** of the subgraph node;
* **`graph-output`** — its port becomes an **output** of the subgraph node.

The **port name** of the graph-input / graph-output node is the name of the subgraph's port. Its
action (or the port's description) tells the agent — and you — what goes in or comes out.

```
 graph examples/lib/voice                  [name] = a graph-input / graph-output node
 ┌───────────────────────────────────────────────────────┐
 │ [frequency] ──▶ osc ──▶ vca ──▶ [signal]              │
 │                          ▲ gain                       │
 │ [gate] ───────▶ env ─────┘                            │
 └───────────────────────────────────────────────────────┘

 graph examples/poly-synth — the voice used twice
                         ┌─────────────────┐
 kb.note ──▶ mtof ──────▶│ frequency       │
 kb.gate ───────────────▶│ gate     voice1 │
                         │          signal ├──▶ mix ──▶ dac
                         └─────────────────┘     ▲
                         ┌─────────────────┐     │
 mtof ──▶ fifth ────────▶│ frequency       │     │
 kb.gate ───────────────▶│ gate     voice2 │     │
                         │          signal ├─────┘
                         └─────────────────┘
```

Graph inputs and outputs are listed in node order (top to bottom in the file). The Inspector shows a
graph's interface when nothing is selected.

## Using a graph as a node

* Add a **`subgraph`** node and pick the graph in the Inspector's target dropdown (or *New graph…*).
  Its ports appear, mirroring the target's graph-inputs and graph-outputs. Quicker: drag the graph
  from the Explorer onto the canvas.
* Need another input or output? Click the **+** on the subgraph node (or drop a wire on it): halugraph
  adds the port *and* a matching `graph-input` / `graph-output` to the graph it calls, as one undo step
  (see [Adding your own ports](editor.md#adding-your-own-ports)). Other subgraph nodes calling the same
  graph then show the port mismatch below.
* Double-click a subgraph node — or right-click → **Open subgraph** — to open the graph it calls.

Each subgraph node is a separate **instance**: two `voice` nodes are two synth voices, each with its
own oscillator and envelope.

## Going in and out

`Ctrl+↓` opens the graph the selected subgraph node calls, and `Ctrl+↑` goes back up to the node you came from. The toolbar shows
where you are, for example `main › poly-synth › voice`: click a name to go there. When several nodes use the graph, **used in 2
places** beside it lists them all.

## When the agent makes one

The agent [draws what you say](agent.md#it-draws-while-you-talk), and it makes a subgraph for a part that has a name you would use and
about four nodes or more, or that is used twice. It keeps a graph below about twelve nodes and goes at most three levels deep.
Parts of a part go into its folder: `echo/filter`. It does not split what you made without asking.

## Extract to subgraph

Select some nodes and press **Ctrl+G** ([all shortcuts](keyboard-and-mouse.md)) (or right-click → **Extract to subgraph**, or the button in the
Inspector for a multiple selection). halugraph:

1. moves the selected nodes into a **new graph** (you choose its name);
2. adds a `graph-input` for every wire that came *into* the selection and a `graph-output` for every
   wire that went *out*;
3. puts a single `subgraph` node in their place, wired exactly as before.

The page order of the App's `content` and every other wire order are kept. The App node, graph-inputs
and graph-outputs are never moved into the new graph. Undo (`Ctrl+Z`) takes it all back — the new
graph too.

## When the interface changes

If you add, rename or remove graph-inputs / graph-outputs in a graph, the subgraph nodes that call it
still have the old ports. The Problems panel shows a **port mismatch** warning on those nodes; select
one and click **Sync ports** in the Inspector — wires stay on ports with the same name. The agent always
follows the target graph's current interface when it compiles.

## Rules

* A graph cannot call itself, directly or through other graphs — **recursion** is an error (the agent
  could not build an infinite app).
* A graph used as a subgraph should not contain an **App** (`output`) node; the app has one page. If it
  does, it is ignored inside the subgraph and you get a warning.
* Renaming a graph (Explorer, `F2`) updates every subgraph node that calls it and every *Became* link to it in a map; deleting it leaves
  those nodes with an *unknown graph* error.
* A [map](concepts.md#maps) can only contain maps, and no other graph can contain a map.
* The graph you compile may be any graph with an App node; its subgraphs are compiled with it (each
  one once, as a reusable factory in `app/src/graphs/`).

## Example

Open `examples/poly-synth`: two `subgraph` nodes call `examples/lib/voice`, a small synth voice with
the graph inputs `frequency` and `gate` and the graph output `signal`. Change the voice once and both
voices change.
