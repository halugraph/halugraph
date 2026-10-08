/**
 * The fake Messages API of the opt-in Claude Code checks (`claudeFakeApi.ts`), offline: what it answers (the script's
 * steps, streamed or as one message, "ok" for everything else), what it records, and `runClaude` — in-process and as
 * the script a network namespace runs — with a stand-in CLI (a node script that talks to `ANTHROPIC_BASE_URL`).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree } from '../src/server/testSpawn';
import { contentText, runClaude, startClaudeFakeApi, type ClaudeFakeApi, type ClaudeRun } from './claudeFakeApi';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The events of a streamed answer, parsed back. */
function parseEvents(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((b) => b.trim())
    .map((b) => {
      const [ev, data] = b.split('\n');
      expect(ev).toMatch(/^event: /);
      expect(data).toMatch(/^data: /);
      return { event: ev.slice(7), data: JSON.parse(data.slice(6)) as Record<string, unknown> };
    });
}

const post = (api: ClaudeFakeApi, p: string, body: unknown) => fetch(`${api.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('startClaudeFakeApi', () => {
  let api: ClaudeFakeApi;
  afterEach(async () => {
    await api?.stop();
  });

  it('a main-loop request takes the next step: a tool call (streamed), then a text; the rest gets "ok"', async () => {
    api = await startClaudeFakeApi({ steps: [{ tool: 'Agent', input: { prompt: 'p ✨', subagent_type: 'general-purpose' } }, { text: 'done' }] });
    const tools = [{ name: 'Agent' }, { name: 'Bash' }];
    const first = await post(api, '/v1/messages?beta=true', { model: 'm', stream: true, system: [{ type: 'text', text: 'SYSTEM' }], tools, messages: [{ role: 'user', content: 'hi' }] });
    expect(first.headers.get('content-type')).toBe('text/event-stream');
    const events = parseEvents(await first.text());
    expect(events.map((e) => e.event)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(events[1].data.content_block).toMatchObject({ type: 'tool_use', name: 'Agent', input: {} });
    expect(JSON.parse((events[2].data.delta as { partial_json: string }).partial_json)).toEqual({ prompt: 'p ✨', subagent_type: 'general-purpose' });
    expect(events[4].data.delta).toMatchObject({ stop_reason: 'tool_use' });
    // a request without tools (a title) takes no step
    const title = await (await post(api, '/v1/messages', { model: 'm', messages: [{ role: 'user', content: 'title?' }] })).json();
    expect(title).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    // the tool result is the user's: the next step, as one JSON message
    const second = await (await post(api, '/v1/messages', { model: 'm', tools, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Agent', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'sub said ok' }] }] })).json();
    expect(second).toMatchObject({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' });
    // the script is used up
    const third = await (await post(api, '/v1/messages', { model: 'm', tools, messages: [{ role: 'user', content: 'again' }] })).json();
    expect(third).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    const r = api.requests();
    expect(r.map((q) => q.step)).toEqual([0, null, 1, null]);
    expect(r[0]).toMatchObject({ index: 0, method: 'POST', path: '/v1/messages', tools: ['Agent', 'Bash'] });
    expect(r[0].text).toBe('SYSTEM\nhi');
    expect(r[2].text).toContain('sub said ok');
  });

  it("system messages after the user's do not hide it (Claude Code 2.1.294 ends a request with the environment)", async () => {
    api = await startClaudeFakeApi({ steps: [{ tool: 'Agent', input: {} }, { text: 'second' }] });
    const tools = [{ name: 'Agent' }];
    const answer = await (await post(api, '/v1/messages', { model: 'm', tools, messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: [{ type: 'text', text: '# Environment' }] }] })).json();
    expect(answer).toMatchObject({ content: [{ type: 'tool_use', name: 'Agent' }], stop_reason: 'tool_use' });
    // …but an assistant message last is not the user's
    await post(api, '/v1/messages', { model: 'm', tools, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'x' }, { role: 'system', content: 'env' }] });
    expect(api.requests().map((q) => q.step)).toEqual([0, null]);
    expect(api.requests()[0].text).toBe('hi\n# Environment');
  });

  it('a streamed text answer; count_tokens, models and unknown paths', async () => {
    api = await startClaudeFakeApi({ steps: [{ text: 'line 1\nline 2' }] });
    const events = parseEvents(await (await post(api, '/v1/messages', { model: 'm', stream: true, tools: [{ name: 'Read' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })).text());
    expect(events[2].data.delta).toEqual({ type: 'text_delta', text: 'line 1\nline 2' });
    expect(events[4].data.delta).toMatchObject({ stop_reason: 'end_turn' });
    expect(await (await post(api, '/v1/messages/count_tokens', { messages: [] })).json()).toEqual({ input_tokens: 1 });
    expect((await fetch(`${api.url}/v1/models`)).status).toBe(200);
    const missing = await fetch(`${api.url}/v1/other`);
    expect(missing.status).toBe(404);
    expect(api.requests().map((q) => q.path)).toEqual(['/v1/messages', '/v1/messages/count_tokens', '/v1/models', '/v1/other']);
  });

  it('contentText: strings, text blocks, tool results (nested) and tool inputs', () => {
    expect(contentText('a')).toBe('a');
    expect(contentText([{ type: 'text', text: 'a' }, { type: 'tool_result', content: [{ type: 'text', text: 'b' }] }, { type: 'tool_use', input: { c: 1 } }, null, 7])).toBe('a\nb\n{"c":1}\n\n');
    expect(contentText(undefined)).toBe('');
  });
});

describe('runClaude, with a stand-in CLI', () => {
  let dir: string;
  let cli: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg claude fake ✨ '));
    cli = path.join(dir, 'fake-claude.mjs');
    // asks the API twice, as a main loop would, and prints what it got
    fs.writeFileSync(
      cli,
      [
        "const url = process.env.ANTHROPIC_BASE_URL + '/v1/messages';",
        "const ask = (messages) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', tools: [{ name: 'Agent' }], messages }) }).then((r) => r.json());",
        "const a = await ask([{ role: 'user', content: process.argv[2] }]);",
        "const b = await ask([{ role: 'user', content: 'x' }, a, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] }]);",
        "console.log(JSON.stringify([a.content[0].name, b.content[0].text, process.env.MARK]));",
        '',
      ].join('\n'),
    );
  });
  afterAll(async () => {
    await removeTree(dir);
  });

  const job = (out?: string) => ({ claude: process.execPath, args: [cli, 'go'], cwd: dir, env: { PATH: process.env.PATH ?? '', MARK: 'm1' }, steps: [{ tool: 'Agent', input: {} }], timeoutMs: 30_000, out });

  it('in-process: the exit status, the output and the requests', async () => {
    const run = await runClaude(job());
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['Agent', 'ok', 'm1']);
    expect(run.requests.map((q) => [q.text, q.step])).toEqual([
      ['go', 0],
      ['x\n{}\nr', null],
    ]);
  });

  it('as the script a network namespace runs (node claudeFakeApi.ts run <job.json>): the same, written to job.out', () => {
    const out = path.join(dir, 'out.json');
    const jobFile = path.join(dir, 'job.json');
    fs.writeFileSync(jobFile, JSON.stringify(job(out)));
    const node = process.features.typescript ? [] : ['--experimental-strip-types'];
    const r = spawnSync(process.execPath, [...node, path.join(HERE, 'claudeFakeApi.ts'), 'run', jobFile], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const run = JSON.parse(fs.readFileSync(out, 'utf8')) as ClaudeRun;
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['Agent', 'ok', 'm1']);
    expect(run.requests).toHaveLength(2);
  });

  it('a CLI that does not stop is killed at the time limit (status null)', async () => {
    const hang = path.join(dir, 'hang.mjs');
    fs.writeFileSync(hang, 'setInterval(() => {}, 1000);\n');
    const run = await runClaude({ claude: process.execPath, args: [hang], cwd: dir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 500 });
    expect(run.status).toBeNull();
    expect(run.requests).toEqual([]);
  });
});
