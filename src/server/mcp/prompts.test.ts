/**
 * The halugraph MCP prompts (spec §6.5 "Resources and prompts"): `compile {compile_id?}` and `review {graph?}`.
 *
 * *(OpenCode)* Placeholder arguments: OpenCode offers the prompts as `/halugraph:compile` and `/halugraph:review` and
 * reads their text with `prompts/get` and each argument set to `$1`, `$2`, … — it puts what the user typed after the
 * command in place of the placeholder later (the last placeholder takes every remaining word, quotes trimmed; nothing
 * typed → empty). So an argument that is exactly `$` + digits looks nothing up and is named exactly once, in a prose
 * sentence that states the empty case, never inside a JSON sample. No prompt text, in any mode, contains a form
 * OpenCode acts on in a command template: `` !`cmd` `` (runs it in a shell), `$ARGUMENTS`, another `$N`, or an `@` at
 * the start of a word (attaches that file). Every tool a text names exists and takes the arguments it shows.
 */
import { compilePaths } from '../compiles';
import { MCP_PROCESS_NOTE } from '../instructions';
import { halugraphPrompts, isPromptPlaceholder } from './prompts';
import { checkArguments } from './schema';
import { halugraphTools, type McpServices } from './tools';

const ID = '20261002-101500';
const UNKNOWN = '20200101-000000';

/** The tools as definitions (no services needed to list them). */
const tools = halugraphTools({} as McpServices, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true });
const byName = new Map(tools.map((t) => [t.name, t]));
const argumentNames = new Set(tools.flatMap((t) => Object.keys(t.inputSchema.properties)));

/** Services with one compile (ID, of graph synth/voice); `lookups` records every `compiles.get`. */
function fake(main: string | undefined = 'main'): { services: McpServices; lookups: string[] } {
  const lookups: string[] = [];
  const services = {
    info: () => ({ hlg: { name: 'P ✨', ...(main === undefined ? {} : { main }) } }),
    compiles: {
      get(id: string) {
        lookups.push(id);
        return id === ID ? { id: ID, graph: 'synth/voice', state: 'requested', requestedAt: '2026-10-02T10:15:00.000Z' } : undefined;
      },
    },
  } as unknown as McpServices;
  return { services, lookups };
}

/** The prompt's text as OpenCode builds its command template: the text messages joined with "\n". */
async function get(services: McpServices, name: string, args: Record<string, string>): Promise<{ text: string; description?: string }> {
  const prompt = halugraphPrompts(services).find((p) => p.name === name);
  if (!prompt) throw new Error(`no prompt ${name}`);
  const r = await prompt.get(args);
  return { text: r.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('\n'), description: r.description };
}

/** What OpenCode 1.18.34 does with a command template (session/prompt.ts `command`): `$N` → the N-th typed word. */
function substitute(template: string, typed: string[]): string {
  const placeholders = template.match(/\$(\d+)/g) ?? [];
  const last = Math.max(0, ...placeholders.map((p) => Number(p.slice(1))));
  return template.replace(/\$(\d+)/g, (_, index: string) => {
    const position = Number(index);
    if (position - 1 >= typed.length) return '';
    if (position === last) return typed.slice(position - 1).join(' ');
    return typed[position - 1];
  });
}

/** Every rule a prompt text keeps, in every mode (spec §6.5 "Placeholder arguments"). */
function expectSafe(text: string, placeholder: string | undefined, label: string): void {
  expect(text, `${label}: OpenCode would run it in a shell`).not.toContain('!`');
  expect(text, label).not.toContain('$ARGUMENTS');
  const dollars = [...text.matchAll(/\$\d+/g)].map((m) => m[0]);
  expect(dollars, `${label}: only the placeholder it was given`).toEqual(placeholder === undefined ? [] : [placeholder]);
  expect(text.match(/(?<![\w`])@/g), `${label}: OpenCode would attach a file`).toBeNull();
  // every tool named with a JSON sample exists and takes those arguments …
  for (const [, name, json] of text.matchAll(/\b([a-z]+(?:_[a-z]+)*) (\{"[^{}\n]*\})/g)) {
    const tool = byName.get(name);
    expect(tool, `${label}: ${name} named in the text`).toBeDefined();
    expect(checkArguments(tool!.inputSchema, JSON.parse(json)), `${label}: ${name} ${json}`).toBeNull();
  }
  // … and every snake_case word is a tool or one of their arguments
  for (const [word] of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) expect(byName.has(word) || argumentNames.has(word), `${label}: ${word}`).toBe(true);
  expect(text, label).toContain(MCP_PROCESS_NOTE);
}

describe('isPromptPlaceholder', () => {
  it.each(['$1', '$2', '$12', '$0', '$007'])('%j is a placeholder', (v) => expect(isPromptPlaceholder(v)).toBe(true));
  it.each(['', '$', '1', '$a', '$1a', ' $1', '$1 ', '$-1', '$ARGUMENTS', '$１', ID, '20261002-101500-$1'])('%j is not', (v) => expect(isPromptPlaceholder(v)).toBe(false));
});

describe('compile {compile_id?}', () => {
  it('no argument: the next compile event (no lookup)', async () => {
    const { services, lookups } = fake();
    const { text } = await get(services, 'compile', {});
    expect(text).toContain('Call wait_for_event. When it returns a compile event');
    expect(lookups).toEqual([]);
  });

  it('a real id that exists: the record text, looked up', async () => {
    const { services, lookups } = fake();
    const { text, description } = await get(services, 'compile', { compile_id: ID });
    expect(text).toContain(`Work on compile ${ID} of graph "synth/voice" (state: requested).`);
    expect(text).toContain(`compile_start {"id":"${ID}"}`);
    expect(text).toContain(`get_graph {"name":"synth/voice","resolved":true,"compile_id":"${ID}"}`);
    expect(text).toContain(`${compilePaths(ID).app}/`);
    expect(description).toBe(`Compile ${ID}`);
    expect(lookups).toEqual([ID]);
  });

  it('a real id that does not exist: "There is no compile …"', async () => {
    const { services, lookups } = fake();
    const { text } = await get(services, 'compile', { compile_id: UNKNOWN });
    expect(text).toContain(`There is no compile ${UNKNOWN} (list_compiles lists them).`);
    expect(lookups).toEqual([UNKNOWN]);
  });

  it.each(['$1', '$12'])('(OpenCode) the placeholder %j: looks nothing up, never "There is no compile", named once in the first sentence', async (placeholder) => {
    const { services, lookups } = fake();
    const { text, description } = await get(services, 'compile', { compile_id: placeholder });
    expect(lookups, 'services.compiles is never read for a placeholder').toEqual([]);
    expect(text).not.toContain('There is no compile');
    expect(text.split('\n')[0]).toBe(`Work on compile "${placeholder}" (empty quotes: the next compile event).`);
    expect(text.split(placeholder)).toHaveLength(2); // exactly once
    expect(description ?? '').not.toMatch(/\$\d/);
    // the steps for "that compile", the lookup and the no-such-compile rule spelled out
    expect(text).toContain('list_compiles');
    expect(text).toMatch(/no such compile[^\n]*wait_for_event/);
    for (const step of ['compile_start', 'get_graph', 'compile_done', 'list_events', 'process/compile.md']) expect(text, step).toContain(step);
    expect(text).toContain('that compile');
  });
});

describe('review {graph?}', () => {
  it('no argument: the main graph; a real value: that graph', async () => {
    const { services } = fake('synth/voice');
    expect((await get(services, 'review', {})).text).toContain('Review graph "synth/voice" by following process/review.md.');
    const { text } = await get(services, 'review', { graph: 'examples/synth' });
    expect(text).toContain('get_graph {"name":"examples/synth","resolved":true}');
    expect(text).toContain('validate {"graph":"examples/synth"}');
    expect((await get(fake(undefined).services, 'review', {})).text).toContain('Review graph "main"');
  });

  it.each([
    ['main', '$1'],
    ['synth/voice', '$1'],
    ['main', '$3'],
  ])('(OpenCode) main graph %j, the placeholder %j: named once, in the first sentence; the samples say "that graph"', async (main, placeholder) => {
    const { services } = fake(main);
    const { text, description } = await get(services, 'review', { graph: placeholder });
    expect(text.split('\n')[0]).toBe(`Review graph "${placeholder}" (empty quotes: the main graph, "${main}").`);
    expect(text.split(placeholder)).toHaveLength(2);
    expect(description ?? '').not.toMatch(/\$\d/);
    expect(text).toContain('that graph');
    for (const step of ['get_graph', 'validate', 'report_error', 'show_dialog', 'process/review.md']) expect(text, step).toContain(step);
  });
});

describe('(OpenCode) every prompt × no argument / a real value / a placeholder', () => {
  const cases: [string, Record<string, string>, string | undefined][] = [
    ['compile', {}, undefined],
    ['compile', { compile_id: ID }, undefined],
    ['compile', { compile_id: UNKNOWN }, undefined],
    ['compile', { compile_id: '$1' }, '$1'],
    ['compile', { compile_id: '$12' }, '$12'],
    ['review', {}, undefined],
    ['review', { graph: 'examples/synth' }, undefined],
    ['review', { graph: '$1' }, '$1'],
  ];

  it('the prompts are exactly compile and review, each with one optional argument', () => {
    const prompts = halugraphPrompts(fake().services);
    expect(prompts.map((p) => [p.name, (p.arguments ?? []).map((a) => [a.name, a.required])])).toEqual([
      ['compile', [['compile_id', false]]],
      ['review', [['graph', false]]],
    ]);
    // the list texts too (OpenCode shows the description next to the command)
    for (const p of prompts) for (const s of [p.title ?? '', p.description ?? '', ...(p.arguments ?? []).map((a) => a.description ?? '')]) expect(s.match(/!`|\$\d|\$ARGUMENTS|(?<![\w`])@/), s).toBeNull();
  });

  it.each(cases)('%s %j: no form OpenCode acts on; every tool named exists with the arguments shown', async (name, args, placeholder) => {
    const { text } = await get(fake().services, name, args);
    expectSafe(text, placeholder, `${name} ${JSON.stringify(args)}`);
  });

  it.each(cases.filter((c) => c[2] !== undefined))('%s %j: never inside a JSON sample, and it reads correctly with nothing and with a value put in', async (name, args, placeholder) => {
    const { text } = await get(fake().services, name, args);
    expect(text, 'the placeholder inside a JSON sample').not.toMatch(/\{[^{}\n]*\$\d+[^{}\n]*\}/);
    const position = Number(placeholder!.slice(1));
    const value = name === 'compile' ? ID : 'examples/synth';
    const empty = substitute(text, []);
    const filled = substitute(text, [...Array.from({ length: position - 1 }, () => 'x'), value]);
    for (const [label, t] of [
      ['nothing typed', empty],
      ['a value typed', filled],
    ] as const) {
      expect(t, label).not.toMatch(/\{[^{}\n]*""[^{}\n]*\}/); // no {"name":""}
      expect(t, label).not.toMatch(/\$\d/);
      expectSafe(t, undefined, `${name} ${label}`);
    }
    const what = name === 'compile' ? 'Work on compile' : 'Review graph';
    expect(empty.split('\n')[0]).toMatch(new RegExp(`^${what} "" \\(empty quotes: `));
    expect(filled.split('\n')[0]).toMatch(new RegExp(`^${what} "${value}" \\(empty quotes: `));
  });
});
