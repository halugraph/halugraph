# Concepts

halugraph has only a handful of ideas. Once they click, everything else is details.

## The big picture

In a classic patcher every node is a finished piece of code. In halugraph a node is a **promise**:
its type says what kind of thing it is (a slider, an oscillator, a shader), and its **action** says,
in your words, what this one should do. The AI agent turns the whole graph into a working web app —
it is the compiler, and your actions are the source code.

```
 graph (what is connected to what)  +  actions (what each node does)  ──▶  agent  ──▶  web app
```

That is why a graph can be *vague* where you don't care ("some nice colours") and *precise* where
you do ("50–2000 Hz, logarithmic"). The agent fills gaps sensibly, writes down every assumption it
made, and asks when it cannot decide.

## Projects

A **project** is a folder with a `.hlg` file in it. It holds your graphs (`graphs/`), the node types
(`nodes/`), the files attached to nodes (`assets/`), the agent's workspace (`agents/`) and its manual
(`AGENTS.md`). The folder is a git
repository: every save is a commit. One halugraph server runs per project; open it in the browser at
the address it prints.

The `.hlg` file names the project, describes it in one sentence and says which graph is the **main**
graph — the one **Compile** builds by default. Set another one with **Set as main graph** (Explorer
or Inspector); the Explorer marks the main graph with ★.

## Graphs

A **graph** is one patch: nodes, their wires and a short description. Graphs are YAML files in
`graphs/`; folders become folders in the Explorer (`graphs/synth/voice.yml` is the graph
`synth/voice`). A graph that contains an `output` node (the **App**) can be compiled into an app. A
graph can also be used *inside* another graph as a reusable block — a [subgraph](subgraphs.md).

### Maps

A **map** is a graph for thinking: what you want, what is still open, what you decided. It is never compiled, so
nothing in it can break your app. The Explorer shows it with a map icon.

* Its nodes are **ideas**. Write the thought into the node and set its status in the Inspector: *Idea*, *Question* or
  *Decision*. The colour follows the status.
* Wire ideas together with their ports `from` and `to`.
* When an idea turns into something, write where into **Became**: `main#echo` is the node `echo` in the graph `main`,
  `echo` is a whole graph. The link on the node opens it.
* A map can contain other maps, like [subgraphs](subgraphs.md): select ideas and press `Ctrl+G`. A map and a graph of
  your app never contain each other.

The buttons for new graphs do not make maps. To make one by hand, create a graph, open its **Source** view and write
`kind: map` as the first line. A new project starts without a map: the agent makes `maps/main` when you tell it a first idea,
or when you ask for a map ([when it does](agent.md#it-draws-while-you-talk)).

## Nodes

A **node** is one box on the canvas. It has:

| part | what it is |
|---|---|
| **id** | its name within the graph (`slider1`, `cutoff`). Letters, digits, `_` and `-`, starting with a letter or `_`; unique per graph. Rename with F2. |
| **type** | the node type it is an instance of (`ui/slider`). The header shows it, coloured by category. |
| **label** | an optional display title (the id is used otherwise) |
| **action** | what this node should do, in your words — the main thing you write |
| **inputs**, **outputs** | its ports, with their wires |
| **attachments** | optional files: a sketch, a screenshot, a sound, a picture ([below](#attachments)) |

The **action** is shown on the node's body and edited in the Inspector (or double-click the text on
the node). An empty action is allowed — the node then does what its type does by default, and the
Problems panel gently reminds you (an *info* item).

### Attachments

A node can carry files. A **reference** shows the agent what you mean — a layout sketch on the App, a
screenshot of a knob you like, a recorded example of a sound; it is never shipped. An **embed** is part
of the app — the sample a `media/audio` node plays, the picture of `media/image`. Add them in the
Inspector, by dropping files on a node, by pasting a screenshot, by recording audio, taking a photo or
drawing in the built-in sketch pad. See [Attachments](attachments.md).

### Writing good actions

* Say **what it should feel like**, not how to code it: *"A big round knob for the filter cutoff,
  glowing orange when turned"*.
* Give **numbers where they matter**: ranges, units, speeds, sizes, colours.
* Mention **behaviour over time**: *"fades in over two seconds"*, *"resets after 10 clicks"*.
* Keep **one node, one job**. If an action grows long, split the node — or use a
  [subgraph](subgraphs.md).
* The **App** node's action describes the whole app: its mood, layout, colours, fonts, whether it
  fills the screen.
* A picture says more than a paragraph: **attach a sketch** of the layout to the App, and describe
  what it shows.

## Node types

A **node type** says what kind of node something is. It is a YAML file in `nodes/` (the type
`audio/dac` is `nodes/audio/dac.yaml`), and it is written *for the compiler* — four fields of plain
text:

| field | answers |
|---|---|
| **function** | What is this node for? |
| **approach** | How is it built? (techniques, browser APIs, what flows through each port) |
| **deliverables** | What must the finished node produce? |
| **preconditions** | What must be true for it to work — and what to report otherwise? |

Plus a one-line **description** (shown in the Library), a **category**, a **colour**, an **icon** and
the **default ports** that new nodes of this type start with. halugraph ships 75 types (the
[node library](node-library.md)); you can edit them and make your own in the node type editor.

The type says what *kind* of node it is; the action says what *this* node does. A `ui/slider` type
knows how sliders work; your action says "vertical, 0–1, labelled *Mix*".

## Ports and wires

**Inputs** are on the left side of a node, **outputs** on the right. A **wire** connects an output
to an input and carries what the output produces: a number, a text, an image, an audio signal, a
page element, or an *event*. An event without a value is called a **bang** (like a button's
`clicked`).

```
 ┌────────────┐          ┌──────────────────┐          ┌──────────┐
 │ slider1    │  value   │ osc1             │  signal  │ dac1     │
 │  ui/slider ├─────────▶│ frequency        ├─────────▶│ left     │
 └────────────┘          │ audio/oscillator │          │ audio/dac│
                         └──────────────────┘          └──────────┘
```

Port names are free text (`frequency`, `left`); a port may even have no name (shown as `·`). Nodes
get the default ports of their type, and you can add, rename, remove and reorder ports in the
Inspector — the agent reads the names, so `cutoff` means more to it than `in2`.

**Custom ports.** Any node (except comments, graph inputs and graph outputs) can have extra inputs
and outputs that only this one node has — invent them as you need them. The small **+** after a
node's last port adds one (or drop a wire on it). A custom port has a name and a short description;
the description tells the AI what the port is for, so write it like you would explain it to a person
(*"Wobble depth 0..1 from the LFO"*). Ports that come from the node type are *defined*; the ones you
add are *custom* (their dot has a dashed ring). If you keep adding the same port to a type, use **Add
to node type defaults** from the port's menu and every new node of that type gets it. See
[The editor](editor.md#adding-your-own-ports).

Many outputs have an `element` port: the thing you see (a button, a canvas). Wire it into the App's
`content` to put it on the page, or into a `ui/layout` / `ui/panel` to group elements first.

### Fan-out and fan-in

* **Fan-out**: one output can feed many inputs — the same slider value into three nodes.
* **Fan-in**: an input can receive many wires. The App's `content` collects every element wired
  into it; `audio/dac` sums every signal wired into `left`.

```
               ┌──▶ gain1.gain                button1.element ──┐
 slider1.value ┼──▶ gain2.gain                label1.element  ──┼──▶ App.content
               └──▶ label1.text               canvas1.element ──┘     (page order = wire order)
```

For fan-in **the order of the wires matters** where it can: elements appear on the page in the order
they were wired. The Inspector lists the wires of each port, in order.

Wires are stored on **both** ends in the files; halugraph keeps them in sync. Feedback loops (an
output wired back into its own node) are allowed — the agent decides how to make them work (e.g.
a delay line).

## Special nodes

Six node types are built in and treated specially:

| node | what it does |
|---|---|
| `output` — the **App** | Your app. Everything wired into `content` becomes the page, in order; `title` sets the page title, `style` the theme. Its action describes the whole app. A graph needs one to be compiled. |
| `comment` | A sticky note. Its text is for you and a hint for the agent about your intent; it is never built. |
| `freeform` | A one-off node that needs no node type of its own: you write *function / approach / deliverables / preconditions* right on the node (Inspector) and add the ports you need. |
| `graph-input` | Inside a graph used as a subgraph: its port becomes an **input** of the subgraph node. |
| `graph-output` | Its port becomes an **output** of the subgraph node. |
| `subgraph` | Uses another graph as a node. Its ports mirror that graph's graph-inputs and graph-outputs. |

The last three are explained in [Subgraphs](subgraphs.md).

## Saving, compiling, previewing

* **Save** (`Ctrl+S`) writes your changes and makes a git commit. Nothing is written before you
  save — except when the agent edits a file because you asked it to; see [The AI agent](agent.md).
* **Compile** (`F5`) saves first, takes a snapshot of the graph and hands it to the agent, which
  builds the app. You can keep patching while it works.
* The **Preview** shows the newest successful build.

Details: [Compiling and preview](compiling-and-preview.md).

## Problems

halugraph checks your graphs while you patch: unknown node types, wires to ports that do not exist,
duplicate ids, an App with nothing wired into it, a subgraph that calls itself… These show up in the
**Problems** panel, as badges on the nodes and in the status bar (⛔ errors, ⚠ warnings). The agent
adds its own findings when it compiles — contradictions ("the slider goes 0–1 but the action says
Hz"), guesses it had to make, wiring that makes no sense. Click a problem to jump to the node.
