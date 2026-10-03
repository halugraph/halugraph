/**
 * The halugraph MCP prompts (spec §6.5 "Resources and prompts"): thin wrappers that point the agent at the
 * project's process documents — `compile {compile_id?}` at process/compile.md, `review {graph?}` at
 * process/review.md — in the MCP tools' terms. Claude Code offers them as `/mcp__halugraph__compile` and
 * `/mcp__halugraph__review`; *(OpenCode)* OpenCode as `/halugraph:compile` and `/halugraph:review`.
 *
 * *(OpenCode)* **Placeholder arguments.** OpenCode never sends what the user typed: it reads a prompt's text with
 * `prompts/get` and every argument set to a positional placeholder (`{"compile_id": "$1"}`, `{"graph": "$1"}` — at
 * the start of its TUI, and whenever it needs the text), then puts the typed words in place of `$1` itself (the last
 * placeholder takes all remaining words, quotes trimmed; nothing typed → empty). So an argument that is exactly `$` +
 * digits (`isPromptPlaceholder`) — whatever the client — looks nothing up (`services.compiles` is not read) and gets a
 * text that works for any value put in later: the placeholder exactly once, in a first sentence that also says what
 * empty quotes mean, and never inside a JSON sample (an empty value would read `{"name":""}`); the steps after it say
 * "that compile" / "that graph". A real value is looked up as before.
 *
 * Every text, in every mode, contains no `` !`…` `` (OpenCode runs it in a shell), no `$ARGUMENTS`, no other `$` +
 * digits, and no `@` at the start of a word (OpenCode attaches that file); prompts.test.ts checks every prompt with no
 * argument, real values and placeholders. `prompts/get` is a read: it never greets or connects the agent (session.ts).
 */
import { compilePaths } from '../compiles';
import { mcpCall, MCP_PROCESS_NOTE } from '../instructions';
import type { McpPrompt, PromptMessage } from './protocol';
import type { McpServices } from './tools';

function user(text: string): PromptMessage {
  return { role: 'user', content: { type: 'text', text } };
}

/** *(OpenCode)* A positional placeholder (`$1`, `$12`): the client puts the real value in later (module header). */
export function isPromptPlaceholder(value: string | undefined): boolean {
  return value !== undefined && /^\$\d+$/.test(value);
}

/** *(OpenCode)* `compile` with a placeholder: the lookup spelled out as steps, for any id (or none) put in later. */
function compileForPlaceholder(placeholder: string): string[] {
  const paths = compilePaths('<its id>');
  return [
    `Work on compile "${placeholder}" (empty quotes: the next compile event).`,
    'Empty quotes: call wait_for_event. When it returns a compile event, follow its "instructions" field and process/compile.md step by step; finish with compile_done, then call wait_for_event again.',
    'Otherwise look that compile up with list_compiles (it shows its graph and state); if there is no such compile, call wait_for_event and handle the next compile event instead.',
    `If its compile event is still queued (${mcpCall('list_events')}), take it with wait_for_event first: its "instructions" field is the exact procedure.`,
    `Then follow process/compile.md step by step: start with compile_start for that compile, read its snapshot with get_graph (its graph as "name", "resolved" true and its id as "compile_id"), write the app in ${paths.app}/, build into ${paths.build}/, and finish with compile_done for that compile.`,
  ];
}

export function halugraphPrompts(services: McpServices): McpPrompt[] {
  return [
    {
      name: 'compile',
      title: 'Compile a graph',
      description: 'Run a halugraph compile the way process/compile.md describes (the compile event carries the details).',
      arguments: [{ name: 'compile_id', description: 'The compile to work on (from its compile event); default: the next compile event.', required: false }],
      async get(args) {
        const id = args.compile_id;
        if (isPromptPlaceholder(id)) {
          return { description: 'Work on the given compile (none given: the next one requested)', messages: [user([...compileForPlaceholder(id!), MCP_PROCESS_NOTE].join('\n'))] };
        }
        const lines: string[] = [];
        if (id) {
          const record = services.compiles.get(id);
          if (!record) {
            lines.push(`There is no compile ${id} (${mcpCall('list_compiles')} lists them). Call wait_for_event and handle the next compile event instead.`);
          } else {
            const paths = compilePaths(id);
            lines.push(
              `Work on compile ${id} of graph "${record.graph}" (state: ${record.state}). Follow process/compile.md step by step.`,
              `If its compile event is still queued (${mcpCall('list_events')}), take it with wait_for_event first: its "instructions" field is the exact procedure.`,
              `Start with ${mcpCall('compile_start', { id })}, read the snapshot with ${mcpCall('get_graph', { name: record.graph, resolved: true, compile_id: id })}, write the app in ${paths.app}/, build into ${paths.build}/, and finish with ${mcpCall('compile_done', { id, summary: '<one line: what you built>' })}.`,
            );
          }
        } else {
          lines.push(
            'Call wait_for_event. When it returns a compile event, follow its "instructions" field and process/compile.md step by step; finish with compile_done, then call wait_for_event again.',
          );
        }
        lines.push(MCP_PROCESS_NOTE);
        return { description: id ? `Compile ${id}` : 'Compile the next requested graph', messages: [user(lines.join('\n'))] };
      },
    },
    {
      name: 'review',
      title: 'Review a graph',
      description: 'Review a graph the way process/review.md describes and tell the artist what you found.',
      arguments: [{ name: 'graph', description: 'The graph to review; default: the project\'s main graph.', required: false }],
      async get(args) {
        const main = (): string => services.info().hlg.main ?? 'main';
        if (isPromptPlaceholder(args.graph)) {
          const that = '<that graph>';
          const text = [
            `Review graph "${args.graph}" (empty quotes: the main graph, "${main()}").`,
            'Follow process/review.md for that graph.',
            `Read it with ${mcpCall('get_graph', { name: that, resolved: true })} and check it with ${mcpCall('validate', { graph: that })}.`,
            `Report each problem with ${mcpCall('report_error', { message: '<what is wrong>', graph: that, node: '<nodeId>' })}, then summarize for the artist with ${mcpCall('show_dialog', { title: 'Review of <that graph>', markdown: '<findings>' })}.`,
            'Do not change any file unless the artist asks you to.',
            MCP_PROCESS_NOTE,
          ].join('\n');
          return { description: 'Review the given graph (none given: the main graph)', messages: [user(text)] };
        }
        const graph = args.graph ?? main();
        const text = [
          `Review graph "${graph}" by following process/review.md.`,
          `Read it with ${mcpCall('get_graph', { name: graph, resolved: true })} and check it with ${mcpCall('validate', { graph })}.`,
          `Report each problem with ${mcpCall('report_error', { message: '<what is wrong>', graph, node: '<nodeId>' })}, then summarize for the artist with ${mcpCall('show_dialog', { title: `Review of ${graph}`, markdown: '<findings>' })}.`,
          'Do not change any file unless the artist asks you to.',
          MCP_PROCESS_NOTE,
        ].join('\n');
        return { description: `Review ${graph}`, messages: [user(text)] };
      },
    },
  ];
}
