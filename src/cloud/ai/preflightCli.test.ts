/**
 * `halugraph-cloud ai preflight` (spec §13.17 The broker) against the fake Gemini. Never a real call: every run that passes the
 * argument and file checks gets the fake as `upstream`, and the command refuses an injected upstream that is not loopback.
 */
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FAKE_GEMINI_KEY, invalidArgument400, startFakeGemini, type FakeGemini, type FakeGeminiOptions } from '../testing/fakeGemini';
import { AI_PREFLIGHT_HELP, runAiPreflight } from './preflightCli';
import { runAiUsage } from './usageCli';

const MODELS = ['gemini-helium', 'gemini-4-carbon'];

describe.skipIf(process.platform === 'win32')('halugraph-cloud ai preflight (spec §13.17) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let keyFile: string;
  let config: string;
  let out: string[];
  let err: string[];
  let fake: FakeGemini | null = null;
  const io = (origin = fake?.url ?? 'http://127.0.0.1:1') => ({ stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), upstream: { origin, family: 4 as const } });
  const args = () => ['--key-file', keyFile, '--config', config];
  const writeConfig = (ai: string) => fsp.writeFile(config, ['public_url: https://halugraph.test', 'preview_domain: preview.test', 'github: { app_id: 1, app_slug: halugraph, client_id: Iv23abc }', `data_dir: ${JSON.stringify(dir)}`, ai, ''].join('\n'));
  const run = async (o: FakeGeminiOptions = {}, script: Parameters<FakeGemini['script']>[0][] = []) => {
    fake = await startFakeGemini({ models: MODELS, strict: true, ...o });
    for (const s of script) fake.script(s);
    return runAiPreflight(args(), io());
  };

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-ai-preflight-'));
    keyFile = path.join(dir, 'key');
    config = path.join(dir, 'cloud.yaml');
    out = [];
    err = [];
    await fsp.writeFile(keyFile, `${FAKE_GEMINI_KEY}\n`, { mode: 0o600 });
    // no prices: the check comes before the owner offers a model
    await writeConfig('ai: { models: [ { model: gemini-helium }, { model: gemini-4-carbon, thinking: high } ] }');
  });
  afterEach(async () => {
    // the key is in no output, whatever happened
    expect([...out, ...err].join('\n')).not.toContain(FAKE_GEMINI_KEY);
    await fake?.close();
    fake = null;
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('two requests per model, as the broker sends them; both pass → exit 0, one line per model', async () => {
    expect(await run()).toBe(0);
    expect(out).toEqual([
      'gemini-helium (thinking medium): pass: streaming, store: false and tool steps without ids work.',
      'gemini-4-carbon (thinking high): pass: streaming, store: false and tool steps without ids work.',
    ]);
    expect(err).toEqual([]);
    const seen = fake!.requests;
    expect(seen.map((r) => [r.rpc, r.model])).toEqual(MODELS.flatMap((m) => [['streamGenerateContent', m], ['streamGenerateContent', m]]));
    const [a, b, c] = seen.map((r) => r.body as any);
    for (const x of [a, b, c]) expect(x).toMatchObject({ store: false, labels: { safety_identifier: expect.any(String) } });
    expect([a.generationConfig.maxOutputTokens, b.generationConfig.maxOutputTokens]).toEqual([4096, 1024]);
    expect([a, c].map((x) => x.generationConfig.thinkingConfig.thinkingLevel)).toEqual(['medium', 'high']);
    expect(a.toolConfig.functionCallingConfig).toEqual({ mode: 'ANY', allowedFunctionNames: ['ping'] });
    expect(b.toolConfig).toBeUndefined();
    // the model's turn with its signature, and no id anywhere
    expect(b.contents.slice(1)).toEqual([
      { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} }, thoughtSignature: expect.any(String) }] },
      { role: 'user', parts: [{ functionResponse: { name: 'ping', response: { name: 'ping', content: 'hello' } } }] },
    ]);
  });

  it('ids required: a third request with matching ids tells so; exit 1', async () => {
    expect(await run({ requireCallIds: true })).toBe(1);
    expect(out[0]).toMatch(/^gemini-helium .*FAIL: Google requires ids on function calls and responses.*Do not go on\.$/);
    expect(fake!.requests).toHaveLength(6);
    const [, model, user] = (fake!.requests[2].body as any).contents;
    expect(model.parts[0].functionCall.id).toBe('hlg-1');
    expect(user.parts[0].functionResponse.id).toBe('hlg-1');
  });

  it("another refusal: Google's message, cleaned, with the key taken out", async () => {
    await writeConfig('ai: { model: gemini-4-carbon, thinking: xhigh }');
    expect(await run()).toBe(1);
    expect(out).toEqual([expect.stringMatching(/^gemini-4-carbon \(thinking xhigh\): FAIL: inconclusive, the first request failed\. Google answered 400: Thinking level xhigh is not supported/)]);
    await fake!.close();
    out = [];
    await writeConfig('ai: { model: gemini-helium }');
    const echo = invalidArgument400(`bad key ${FAKE_GEMINI_KEY} here`);
    expect(await run({}, [echo])).toBe(1);
    expect(out[0]).toContain('bad key');
  });

  it('an error in an array, as a JSON stream answers, still gives its message', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ error: { code: 400, status: 'INVALID_ARGUMENT', message: `ids missing ${FAKE_GEMINI_KEY}` } }]));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      expect(await runAiPreflight(args(), io(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))).toBe(1);
      expect(out[0]).toContain('Google answered 400: ids missing [redacted]');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('an answer without a count of the input → inconclusive: the budgets could not be metered', async () => {
    await writeConfig('ai: { model: gemini-helium }');
    expect(await run({}, [{ parts: [[{ functionCall: { name: 'ping', args: {} } }]], usage: { totalTokenCount: 5 } }])).toBe(1);
    expect(out[0]).toMatch(/inconclusive, .*no count of the input tokens/);
    await fake!.close();
    out = [];
    expect(await run({}, [{}, { usages: [null, null, null] }])).toBe(1);
    expect(out[0]).toMatch(/inconclusive, .*no count of the input tokens/);
  });

  it('a 400 with and without ids is not blamed on the ids', async () => {
    await writeConfig('ai: { model: gemini-helium }');
    expect(await run({}, [{}, invalidArgument400('something else'), invalidArgument400('something else')])).toBe(1);
    expect(out[0]).toMatch(/inconclusive, .* with and without ids\. Google answered 400: something else/);
  });

  it('no function call → inconclusive, nothing more is asked; no answer → inconclusive', async () => {
    await writeConfig('ai: { model: gemini-helium }');
    expect(await run({}, [{ chunks: ['hello'] }])).toBe(1);
    expect(out[0]).toMatch(/inconclusive, the model did not call the function/);
    expect(fake!.requests).toHaveLength(1);
    out = [];
    expect(await runAiPreflight(args(), io('http://127.0.0.1:1'))).toBe(1);
    expect(out[0]).toMatch(/inconclusive, the first request failed/);
  });

  it('nothing is asked: no ai:, a bad key file, an upstream that is not loopback → 1', async () => {
    fake = await startFakeGemini({ models: MODELS });
    // a name that never resolves (RFC 6761), so a broken check cannot reach anybody
    expect(await runAiPreflight(args(), io('https://gemini.invalid'))).toBe(1);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    const link = path.join(dir, 'link');
    await fsp.symlink(keyFile, link);
    await fsp.writeFile(path.join(dir, 'empty'), '\n');
    for (const f of [link, path.join(dir, 'empty'), dir, path.join(dir, 'none')]) {
      err = [];
      expect(await runAiPreflight(['--key-file', f, '--config', config], io()), f).toBe(1);
      expect(err[0]).toContain('the key file');
      expect(err[0]).not.toContain(f);
    }
    await writeConfig('');
    expect(await runAiPreflight(args(), io())).toBe(1);
    expect(err.at(-1)).toContain('no ai:');
    expect(fake.requests).toHaveLength(0);
  });

  it('the key given in place of a file name, or as an option, is not repeated', async () => {
    for (const a of [['--key-file', FAKE_GEMINI_KEY, '--config', config], [`--key=${FAKE_GEMINI_KEY}`], [`--key-file=${FAKE_GEMINI_KEY}`], [FAKE_GEMINI_KEY]]) {
      err = [];
      expect(await runAiPreflight(a, io())).not.toBe(0);
      expect(err.length).toBeGreaterThan(0);
      expect(err.join('\n')).not.toContain(FAKE_GEMINI_KEY);
    }
  });

  it('usage: --key-file is needed, unknown options → 2; --help says that it costs; ai preflight comes through ai', async () => {
    for (const a of [[], ['--key', 'x'], ['--key-file'], ['--key-file', '--config']]) expect(await runAiPreflight(a, io()), a.join(' ')).toBe(2);
    expect(await runAiPreflight(['--help'], io())).toBe(0);
    expect(out).toEqual([AI_PREFLIGHT_HELP]);
    expect(AI_PREFLIGHT_HELP).toMatch(/costs a little/);
    out = [];
    expect(await runAiUsage(['preflight', '--help'], io())).toBe(0);
    expect(out).toEqual([AI_PREFLIGHT_HELP]);
  });
});
