/**
 * The scripted fake model of the opt-in OpenCode checks (`opencodeFakeModel.ts`), offline: what it answers (a tool
 * call streamed, a text as one answer), what it records, and *(OpenCode denies)* `runOpencode` — in-process and as the
 * script a network namespace runs — with a stand-in CLI (a node script that talks to the fake provider's `baseURL`).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree } from '../src/server/testSpawn';
import { FAKE_MODEL_URL, FakeModel, runOpencode, toolResults, type OpencodeJob, type OpencodeRun } from './opencodeFakeModel';

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe('FakeModel', () => {
  let model: FakeModel | undefined;
  afterEach(async () => {
    await model?.stop();
  });

  it('answers a tool step streamed and a text step as one answer; records the request (system, tools, last message)', async () => {
    model = await new FakeModel((req) => (req.stream ? { tool: 'bash', args: { command: 'pwd' } } : { text: 'done ✨' })).start();
    expect(model.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const post = (body: unknown) => fetch(`${model!.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const streamed = await post({ model: 'm', stream: true, tools: [{ function: { name: 'bash' } }], messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'go' }] });
    expect(streamed.headers.get('content-type')).toBe('text/event-stream');
    const events = (await streamed.text()).split('\n\n').filter((e) => e.startsWith('data: {')).map((e) => JSON.parse(e.slice(6)) as { choices: { delta: { tool_calls?: { function: { name: string; arguments: string } }[] }; finish_reason: string | null }[] });
    expect(events[0].choices[0].delta.tool_calls?.[0].function).toEqual({ name: 'bash', arguments: '{"command":"pwd"}' });
    expect(events[1].choices[0].finish_reason).toBe('tool_calls');
    const whole = (await (await post({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'title?' }] }] })).json()) as { choices: { message: { content: string } }[] };
    expect(whole.choices[0].message.content).toBe('done ✨');
    expect(model.requests.map((q) => [q.index, q.stream, q.system, q.tools, q.lastRole, q.lastText])).toEqual([
      [0, true, 'SYS', ['bash'], 'user', 'go'],
      [1, false, '', [], 'user', 'title?'],
    ]);
    expect((await fetch(`${model.url}/models`)).status).toBe(404);
  });
});

describe('runOpencode, with a stand-in CLI', () => {
  let dir: string;
  let cli: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg opencode fake ✨ '));
    cli = path.join(dir, 'fake-opencode.mjs');
    // a title request, then a main loop that answers each bash call until the model writes a text; prints what it saw
    fs.writeFileSync(
      cli,
      [
        "const url = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.fake.options.baseURL;",
        "const post = (body) => fetch(url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', ...body }) }).then((r) => r.json());",
        "const tools = [{ type: 'function', function: { name: 'bash' } }];",
        "await post({ messages: [{ role: 'user', content: 'title?' }] });",
        "const messages = [{ role: 'user', content: process.argv[2] }];",
        'let answer = await post({ tools, messages });',
        'while (answer.choices[0].message.tool_calls?.length) {',
        '  const call = answer.choices[0].message.tool_calls[0];',
        "  messages.push({ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'ran ' + JSON.parse(call.function.arguments).command });",
        '  answer = await post({ tools, messages });',
        '}',
        'console.log(JSON.stringify([url, answer.choices[0].message.content, process.env.MARK]));',
        '',
      ].join('\n'),
    );
  });
  afterAll(async () => {
    await removeTree(dir);
  });

  const config = JSON.stringify({ provider: { fake: { options: { baseURL: FAKE_MODEL_URL } } } });
  const job = (out?: string): OpencodeJob => ({
    file: process.execPath,
    args: [cli, 'go'],
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', OPENCODE_CONFIG_CONTENT: config, MARK: 'm1 ✨' },
    steps: [{ tool: 'bash', args: { command: 'uname -s' } }, { tool: 'bash', args: { command: 'pwd' } }, { text: 'done' }],
    timeoutMs: 30_000,
    out,
  });
  const expectRun = (run: OpencodeRun) => {
    expect(run.status, run.stderr).toBe(0);
    const [url, text, mark] = JSON.parse(run.stdout) as string[];
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/); // the placeholder became the fake model's address
    expect([text, mark]).toEqual(['done', 'm1 ✨']);
    expect(run.requests.map((q) => q.tools.length)).toEqual([0, 1, 1, 1]); // the title, then three main-loop requests
    expect(toolResults(run.requests.at(-1)!).map((t) => [t.tool, t.output])).toEqual([
      ['bash', 'ran uname -s'],
      ['bash', 'ran pwd'],
    ]);
  };

  it('FAKE_MODEL_URL never resolves (.invalid): a run that kept it reaches no model', () => {
    expect(new URL(FAKE_MODEL_URL).hostname.endsWith('.invalid')).toBe(true);
  });

  it('in-process: the steps answer the main loop by its tool results, a request without tools gets a title', async () => {
    expectRun(await runOpencode(job()));
  });

  it('as the script a network namespace runs (node opencodeFakeModel.ts run <job.json>): the same, written to job.out', () => {
    const out = path.join(dir, 'out.json');
    const jobFile = path.join(dir, 'job.json');
    fs.writeFileSync(jobFile, JSON.stringify(job(out)));
    const node = process.features.typescript ? [] : ['--experimental-strip-types'];
    const r = spawnSync(process.execPath, [...node, path.join(HERE, 'opencodeFakeModel.ts'), 'run', jobFile], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    expectRun(JSON.parse(fs.readFileSync(out, 'utf8')) as OpencodeRun);
  });

  it('a CLI that does not stop is killed at the time limit (status null), by the given kill when there is one', async () => {
    const hang = path.join(dir, 'hang.mjs');
    fs.writeFileSync(hang, 'setInterval(() => {}, 1000);\n');
    const plain = await runOpencode({ ...job(), args: [hang], timeoutMs: 500 });
    expect(plain.status).toBeNull();
    expect(plain.requests).toEqual([]);
    let killed = 0;
    const own = await runOpencode({ ...job(), args: [hang], timeoutMs: 500 }, { kill: (child) => (killed++, child.kill('SIGKILL')) });
    expect([own.status, killed]).toEqual([null, 1]);
  });
});
