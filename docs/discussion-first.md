# Discussion first — design and roadmap

A design note, not a contract: `docs/spec.md` stays binding, and each step below updates it when it lands.

## Goal

The user talks to one **discussion agent** about what they want to make. That agent keeps the project's maps (graphs
with subgraphs) up to date and hands longer work to others, so it can always answer. The halugraph is what both sides
look at while they talk; patching by hand stays possible everywhere.

## Why it needs more than a layout

Today one agent runs one loop: `wait`, handle the event, `wait` again. During a compile it does not read messages until
it peeks at its queue, so the user may write into silence for many minutes.

| role | runs | may |
|---|---|---|
| discussion agent (lead) | the `wait` loop, in the foreground | talk to the user, edit maps and graphs, start and cancel work |
| worker (side agent) | in the background, one bounded task: a compile, a node type, research | report progress and a result on its task |
| workflow | in the background, several phases with workers: a large compile, a rewrite, a review | the same; a phase is a line of progress |

Workers never call `wait`, `ask_user` or `show_dialog`: one queue has one reader. A worker that needs a decision
reports its task as *blocked* with the question and ends its turn. That is a pause: the lead decides or asks the user,
and the same task goes on, with the same agent or a new one.

## Steps (one pull request each)

1. **The conversation in its own column.** The default layout, the message box, *Plan it with me*.
2. **Work items** (spec §6.6). The server keeps tasks: `{ id, kind: worker | workflow, title, state, text?, progress?,
   compileId? }`, with matching client commands and MCP tools. A finished or blocked task queues an event, which wakes the
   lead. While a task builds a compile, later compiles wait and everything else passes them. The Agent panel shows a card per task. A task tied to a compile carries its id, so a worker's updates land on
   the right compile card although the lead is waiting again. The project manual changes to "discuss and delegate".
   An agent CLI without background agents keeps today's behaviour.
3. **Tracked prompts** (spec §6.7, done). The conversation is stored in the project (`agents/conversation/`, Markdown) and
   committed on save, and the panel shows it again after a restart. A project repository can be public and messages can
   hold private text, so the user chooses per clone: only a project that halugraph makes with its own repository starts
   with storing on, every other one asks and stores nothing before the answer. The state is always visible above the
   message box, a message or an answer can be left out with what follows from it, stored messages can be deleted, and
   Push asks before it sends them.
4. **Maps and drawing by default** (spec §3.5, §5.5, §6.2, done). The lead draws what the user says as graphs with subgraphs,
   without being asked, through one call that is applied as a whole or not at all; each change is a card with Undo. A graph
   kind for ideas, questions and decisions, the map, is linked to the graphs that implement them and never compiled.
5. **The chat first** (spec §7.1, §7.5, §7.8, done). A new project opens as one conversation; a scripted guide, marked as such, leads from
   it to the graph, the Preview and the full editor. Existing projects keep their view.
6. **attolang as the target.** halugraph → attolang → C++ → WebAssembly + WebGPU, beside the current Vite + TypeScript
   target until it can replace it.

## What git tracks

| artefact | tracked |
|---|---|
| prompts and answers | yes, once the user stores them (step 3) |
| halugraphs: graphs, maps, node types | yes |
| attolang sources, also when generated | yes |
| generated C++, wasm and other build output | no |

## The attolang compiler (separate repository, orgasm)

The compiler is to be rewritten: the concept stays similar, and the language covers what C++20 offers, including
coroutines, lambdas, `constexpr`, concepts, and functions that operate on types. That work has its own design note in
that repository; the interface to halugraph is the `.atto` file.
