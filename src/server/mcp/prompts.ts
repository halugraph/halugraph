/**
 * The halugraph MCP prompts (spec §6.5 "Resources and prompts"): thin wrappers that point the agent at the
 * project's process documents — `compile {compile_id?}` at process/compile.md, `review {graph?}` at
 * process/review.md — in the MCP tools' terms. Claude Code offers them as `/mcp__halugraph__compile` and
 * `/mcp__halugraph__review`.
 */
import { compilePaths } from '../compiles';
import { mcpCall, MCP_PROCESS_NOTE } from '../instructions';
import type { McpPrompt, PromptMessage } from './protocol';
import type { McpServices } from './tools';

function user(text: string): PromptMessage {
  return { role: 'user', content: { type: 'text', text } };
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
        const graph = args.graph ?? services.info().hlg.main ?? 'main';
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
