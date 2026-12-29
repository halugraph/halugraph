# The halugraph client — command by command

`tools/cmd/halugraph-client` is your bridge to halugraph when you do not use its MCP tools (those are in
`tools/doc/halugraph-mcp.md`). Run it from the project root. It prints pretty JSON on stdout; errors
are JSON `{"error", "hint"}` on stderr — read the `hint`. `--help` works everywhere; exit codes: AGENTS.md
§8. Details: `tools/doc/halugraph-client.md` (long).

## 1. Commands

| command | purpose |
|---|---|
| `tools/cmd/halugraph-client hello --name N` | register; project info + the loop |
| `tools/cmd/halugraph-client wait [--timeout S]` | block for the next event (default 540 s; Bash timeout 600000 ms) |
| `tools/cmd/halugraph-client events` | peek at queued events (does not consume) |
| `tools/cmd/halugraph-client status KEY TEXT --state busy\|idle\|done\|error [--progress P]` · `status KEY --clear` | upsert / remove a status line |
| `tools/cmd/halugraph-client notify MESSAGE --level info\|success\|warning\|error [--title T]` | a toast |
| `tools/cmd/halugraph-client dialog --title T --markdown M` (or `--file F`) `[--action A]… [--input] [--no-wait]` | markdown dialog (blocks like `ask` unless `--no-wait`) |
| `tools/cmd/halugraph-client ask QUESTION [--title T] [--choice C]… [--input]` | blocking question → `answered` / `pending` / `cancelled` (AGENTS.md §4) |
| `tools/cmd/halugraph-client dialog-wait ID` · `tools/cmd/halugraph-client dialog-cancel ID` | wait for / withdraw a dialog |
| `tools/cmd/halugraph-client error MESSAGE [--severity] [--code] [--graph] [--node] [--port] [--side] [--node-type] [--file] [--line] [--compile]` | report a problem to the Problems panel |
| `tools/cmd/halugraph-client errors list` · `tools/cmd/halugraph-client errors clear [--compile ID]` | list / clear your reported problems (`--compile ID`: one compile's only) |
| `tools/cmd/halugraph-client log TEXT [--level debug\|info\|warning\|error]` | a timeline line |
| `tools/cmd/halugraph-client compile start ID` · `compile progress ID TEXT [--progress P]` · `compile done ID [--failed] [--summary S]` · `compile list` · `compile request [--graph G] [--reason R]` | compile lifecycle; `request`: only while a message asks (AGENTS.md §5) |
| `tools/cmd/halugraph-client task start TITLE [--compile ID] [--kind worker\|workflow]` · `task update ID TEXT [--progress P] [--state S]` · `task show [ID]` | background tasks (AGENTS.md §3) |
| `tools/cmd/halugraph-client edit --file F` (`-` = stdin) or `edit --ops JSON` | change graphs: a batch of operations, all or nothing (`process/graphs.md` §4) |
| `tools/cmd/halugraph-client graph NAME [--resolved] [--compile ID]` | a graph (resolved = definitions inlined, subgraphs included) |
| `tools/cmd/halugraph-client node NAME` | a node type definition |
| `tools/cmd/halugraph-client graphs` · `tools/cmd/halugraph-client nodes` | list graphs / node types |
| `tools/cmd/halugraph-client validate [--graph G]` | validator diagnostics from disk |
| `tools/cmd/halugraph-client info` (alias `tools/cmd/halugraph-client project`) | project info, URLs |
| `tools/cmd/halugraph-client ping [--wait S]` | is halugraph reachable? `--wait S`: block until it answers (else exit 3) |

## 2. What you need → the command

| need | command |
|---|---|
| show what you are doing | `tools/cmd/halugraph-client status agent "Compiling synth…" --state busy` |
| back to waiting | `tools/cmd/halugraph-client status agent "Ready" --state idle` |
| compile progress (Compiles panel + status bar) | `tools/cmd/halugraph-client compile progress <id> "Generating node modules" --progress 0.5` |
| short result / alert (toast) | `tools/cmd/halugraph-client notify "Added a reverb — Ctrl+S saves it" --level success` |
| longer explanation (markdown dialog) | `tools/cmd/halugraph-client dialog --title "What I changed" --markdown "…"` or `--file agents/tmp/reply.md` |
| a blocking question | `tools/cmd/halugraph-client ask "Should the synth be polyphonic?" --choice "Mono" --choice "Poly"` |
| report a problem on the graph | `tools/cmd/halugraph-client error "…" --graph synth --node osc1 --compile <id>` (AGENTS.md §6) |
