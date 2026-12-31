/**
 * halugraph AI with the REAL OpenCode (spec §13.17, §13.11) — opt-in: `HALUGRAPH_TEST_OPENCODE=<path to
 * opencode>` (a checked version: `OPENCODE_CHECKED_VERSIONS`). Skipped otherwise, and on Windows (cloud mode is Linux-only, spec §13).
 *
 * The harness with `ai` (the process backend, the broker in process, the fake Gemini — **never a real model**: the
 * only upstream is the fake on 127.0.0.1, and the harness refuses a Gemini key in its environment). OpenCode runs
 * through the workspace's generated launcher (`<run>/ai-files/opencode`, the supervisor's files) with an allow-listed
 * environment and a scratch home (XDG folders, TMPDIR), OpenCode's update check and models download off, every process
 * it starts marked so the test finds what it left:
 *
 *  1. `opencode run "say hi"` prints the fake's text; the fake saw `streamGenerateContent?alt=sse`, its own key (the
 *     broker's), `thinkingLevel: "medium"`, no `thinkingBudget`, no `x-opencode-session-id`; through a recording relay
 *     the test notes whether OpenCode (Bun) sends Content-Length or chunked;
 *  2. fail-closed: the config deleted → neither the fake Gemini nor a local stand-in for OpenCode Zen (the models
 *     URL) receives anything;
 *  3. a project `opencode.json` with `enabled_providers: ["anthropic"]` → still only halugraph;
 *  4. compaction: a request over `max_request_mb` (1 MiB here, by a PDF, which OpenCode sends whole) → 413 `too-big` → OpenCode compacts, and every
 *     request that reached the fake fits.
 *
 * Several models: the supervisor's two files made directly, OpenCode against a strict fake without a broker between them
 * (what OpenCode itself sends): a tool step on each model, titles on the cheaper one, the refused choice, and two facts about
 * OpenCode, that it refuses `xhigh` and that it sends function calls without an `id`.
 *
 * The local model (spec §13.17): the harness with `ai.local` and the fake model server, never a real one. A tool step, a picture and the title
 * go to it and nothing to Google; too long a session is compacted; a computer that is off; in a real terminal a session
 * that goes on with the other side by name, `/sessions`, `/models` both ways and Esc.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { forceKill } from '../../server/testSpawn';
import { AI_KNOWN_LEVELS } from '../aiAccess';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini, type FakeGeminiOptions } from '../testing/fakeGemini';
import { contextError400, type FakeLocalModel } from '../testing/fakeLocalModel';
import { createProject, HARNESS_AI_LOCAL, harnessAiModels, makeFakeBuilds, openProject, startCloudHarness, type CloudHarness, type HarnessSession } from '../testing/harness';
import { aiOpencodeConfig, aiOpencodeLauncher } from '../workspace/aiOpencode';

const OPENCODE = process.env.HALUGRAPH_TEST_OPENCODE;
const SKIP_REASON = ' (skipped: set HALUGRAPH_TEST_OPENCODE=<path to opencode> — it runs against the fake Gemini only, never a model)';
const MARK_VAR = 'HLG_AI_OPENCODE_TEST_MARK';
const MIB = 1024 * 1024;
const ALICE = { id: 4201, login: 'alice' };

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  pid: number;
}

/** Processes OpenCode left running (the mark in /proc/<pid>/environ; zombies are gone). */
function survivors(mark: string): string[] {
  const out: string[] = [];
  for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK_VAR}=${mark}`)) continue;
      if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'latin1'))) continue;
      out.push(`${pid}: ${fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ')}`);
    } catch {
      // gone meanwhile
    }
  }
  return out;
}

/** A local listener that records every request it gets (OpenCode Zen's stand-in). */
async function recorder(): Promise<{ url: string; hits: string[]; close(): Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A byte relay to `port` that keeps the head of each request (Content-Length or chunked, as OpenCode sent it). */
async function headRelay(port: number): Promise<{ port: number; heads: string[]; close(): Promise<void> }> {
  const heads: string[] = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    let head = '';
    client.on('data', (c: Buffer) => {
      if (head.length < 16_384 && !head.includes('\r\n\r\n')) {
        head += c.toString('latin1');
        if (head.includes('\r\n\r\n')) heads.push(head.slice(0, head.indexOf('\r\n\r\n')));
      }
    });
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as net.AddressInfo).port, heads, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** The allow-listed environment of an OpenCode run: a scratch home, no sign-in, no setting of the developer's. */
function opencodeEnv(home: string, zenUrl: string, mark: string): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    PATH: [path.dirname(OPENCODE!), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter),
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    TMPDIR: path.join(home, 'tmp'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    // where a models download or a Zen request would go if one happened anyway
    OPENCODE_MODELS_URL: zenUrl,
    [MARK_VAR]: mark,
  };
  fs.mkdirSync(e.TMPDIR!, { recursive: true });
  return e;
}

/** `<launcher> <args>` in `cwd` with a new home under `tmp` → status and output (killed after the timeout). */
async function launchOpencode(o: { launcher: string; args: string[]; cwd: string; tmp: string; zenUrl: string; mark: string; timeoutMs?: number }): Promise<Run> {
  const home = await fsp.mkdtemp(path.join(o.tmp, 'home-'));
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(o.launcher, o.args, { cwd: o.cwd, env: opencodeEnv(home, o.zenUrl, o.mark), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => forceKill(child), o.timeoutMs ?? 180_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, pid: child.pid ?? -1 });
    });
  });
}

/** Nothing OpenCode started is left after 10 s. */
async function expectNoSurvivors(mark: string): Promise<void> {
  const until = performance.now() + 10_000;
  let left = survivors(mark);
  while (left.length > 0 && performance.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    left = survivors(mark);
  }
  expect(left, 'processes OpenCode left behind').toEqual([]);
}

describe.skipIf(!OPENCODE || process.platform === 'win32')(`halugraph AI with the real OpenCode${OPENCODE ? '' : SKIP_REASON}`, () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let zen: Awaited<ReturnType<typeof recorder>>;
  const mark = randomBytes(8).toString('hex');
  const logs: string[] = [];
  const saved = { home: process.env.HALUGRAPH_HOME, agentPath: process.env.HALUGRAPH_AGENT_PATH };
  const files = () => path.join(h.dataDir, 'run', String(ALICE.id), 'ai-files');
  const projectDir = () => path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'synth');

  const launch = (launcher: string, args: string[], timeoutMs?: number) => launchOpencode({ launcher, args, cwd: projectDir(), tmp, zenUrl: zen.url, mark, timeoutMs });

  beforeAll(async () => {
    tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai opencode ü-')));
    await fsp.mkdir(path.join(tmp, 'no-agents'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    process.env.HALUGRAPH_AGENT_PATH = path.join(tmp, 'no-agents');
    zen = await recorder();
    // 1 MiB requests at most: OpenCode's own requests fit; the compaction case does not
    h = await startCloudHarness({ users: [ALICE], ...(await makeFakeBuilds(tmp)), ai: { maxRequestBytes: MIB }, log: (l) => logs.push(l) });
    alice = await h.signIn('alice');
    await createProject(alice, 'synth');
    await openProject(alice, 'synth', 180_000);
  });

  afterAll(async () => {
    await h?.close();
    await zen?.close();
    for (const [k, v] of [
      ['HALUGRAPH_HOME', saved.home],
      ['HALUGRAPH_AGENT_PATH', saved.agentPath],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  afterEach(() => expectNoSurvivors(mark));

  it('opencode run "say hi" through the launcher: the fake\'s text; the fake saw the rewritten stream with its own key; Content-Length or chunked noted', async () => {
    const before = h.ai!.gemini.requests.length;
    const r = await launch(path.join(files(), 'opencode'), ['run', 'say hi']);
    expect(r.status, `${r.stdout}\n${r.stderr}`.slice(-4000)).toBe(0);
    expect(r.stdout).toContain(h.ai!.gemini.defaultText.trim().split(' ').slice(0, 3).join(' '));
    const seen = h.ai!.gemini.requests.slice(before).filter((q) => q.rpc === 'streamGenerateContent');
    expect(seen.length).toBeGreaterThan(0);
    for (const q of seen) {
      expect(q.query).toEqual({ alt: 'sse' });
      expect(q.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
      expect(q.headers['x-opencode-session-id']).toBeUndefined();
      const g = (q.body as { generationConfig?: { thinkingConfig?: Record<string, unknown> } }).generationConfig;
      expect(g?.thinkingConfig?.thinkingLevel).toBe('medium');
      expect(JSON.stringify(q.body)).not.toContain('thinkingBudget');
    }
    expect(zen.hits).toEqual([]);

    // the same through a relay that keeps the request heads: a copy of the config whose baseURL is the relay
    // (the launcher names the address too, in OPENCODE_CONFIG_CONTENT, which wins)
    const config = JSON.parse(await fsp.readFile(path.join(files(), 'opencode.json'), 'utf8'));
    const forwarderUrl: string = config.provider.halugraph.options.baseURL;
    const forwarderPort = Number(new URL(forwarderUrl).port);
    const relay = await headRelay(forwarderPort);
    try {
      const copyDir = await fsp.mkdtemp(path.join(tmp, 'relay-'));
      const relayUrl = `http://127.0.0.1:${relay.port}/v1beta`;
      config.provider.halugraph.options.baseURL = relayUrl;
      await fsp.writeFile(path.join(copyDir, 'opencode.json'), JSON.stringify(config));
      const original = await fsp.readFile(path.join(files(), 'opencode'), 'utf8');
      expect(original, 'the launcher names the forwarder').toContain(forwarderUrl);
      const launcher = original.replaceAll(path.join(files(), 'opencode.json'), path.join(copyDir, 'opencode.json')).replaceAll(forwarderUrl, relayUrl);
      await fsp.writeFile(path.join(copyDir, 'opencode'), launcher, { mode: 0o700 });
      const rr = await launch(path.join(copyDir, 'opencode'), ['run', 'say hi again']);
      expect(rr.status, rr.stderr.slice(-2000)).toBe(0);
      const heads = relay.heads.filter((hd) => /^POST /.test(hd));
      expect(heads.length).toBeGreaterThan(0);
      const chunked = heads.filter((hd) => /\r\ntransfer-encoding:\s*chunked/i.test(hd)).length;
      const withLength = heads.filter((hd) => /\r\ncontent-length:/i.test(hd)).length;
      // a fact for spec §13.12: how OpenCode's Bun sends its bodies
      console.log(`halugraph AI: OpenCode sent ${withLength} request(s) with Content-Length and ${chunked} chunked`);
      expect(chunked + withLength).toBe(heads.length);
    } finally {
      await relay.close();
    }
  });

  it('fail-closed: the config deleted → nothing reaches the fake Gemini or the Zen stand-in', async () => {
    const cfg = path.join(files(), 'opencode.json');
    const kept = path.join(tmp, 'opencode.json.kept');
    await fsp.rename(cfg, kept);
    try {
      const before = h.ai!.gemini.requests.length;
      const r = await launch(path.join(files(), 'opencode'), ['run', 'say hi'], 120_000);
      expect(r.status).not.toBe(0);
      expect(h.ai!.gemini.requests.length).toBe(before);
      expect(zen.hits).toEqual([]);
    } finally {
      await fsp.rename(kept, cfg);
    }
  });

  it('a project opencode.json with enabled_providers: ["anthropic"] → still only halugraph', async () => {
    const own = path.join(projectDir(), 'opencode.json');
    const original = await fsp.readFile(own, 'utf8').catch(() => null);
    const merged = { ...(original ? (JSON.parse(original) as object) : {}), enabled_providers: ['anthropic'], model: 'anthropic/claude-sonnet-4' };
    await fsp.writeFile(own, JSON.stringify(merged, null, 2));
    try {
      const before = h.ai!.gemini.requests.length;
      const r = await launch(path.join(files(), 'opencode'), ['run', 'say hi']);
      expect(r.status, r.stderr.slice(-2000)).toBe(0);
      expect(h.ai!.gemini.requests.length).toBeGreaterThan(before);
      expect(zen.hits).toEqual([]);
    } finally {
      if (original === null) await fsp.rm(own, { force: true });
      else await fsp.writeFile(own, original);
    }
  });

  it('compaction: a request over max_request_mb → 413 too-big → OpenCode compacts; every request that reached the fake fits', async () => {
    const big = path.join(projectDir(), 'big notes.pdf');
    // a 1.5 MiB PDF: OpenCode sends it whole (a long text it cuts), so the request is larger than the 1 MiB cap
    await fsp.writeFile(big, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1.5 * MIB, 'x'), Buffer.from('\n%%EOF\n')]));
    const before = h.ai!.gemini.requests.length;
    const logsBefore = logs.length;
    try {
      const r = await launch(path.join(files(), 'opencode'), ['run', 'summarize the attached notes', '-f', big] /* -f takes every word after it */, 240_000);
      expect(logs.slice(logsBefore).some((l) => /too-big/.test(l) && /413/.test(l)), logs.slice(logsBefore).join('\n').slice(-2000)).toBe(true);
      // `opencode run` ends with 1 after any error it showed, also when it went on
      expect(r.stdout).toContain('The conversation was compacted and media files were removed from context');
      const after = h.ai!.gemini.requests.slice(before);
      expect(after.length, `${r.stdout}\n${r.stderr}`.slice(-3000)).toBeGreaterThan(0);
      for (const q of after) expect(q.bodyBytes).toBeLessThanOrEqual(MIB);
    } finally {
      await fsp.rm(big, { force: true });
    }
  });
});

describe.skipIf(!OPENCODE || process.platform === 'win32')(`halugraph AI with several models and the real OpenCode${OPENCODE ? '' : SKIP_REASON}`, () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 60_000 });
  const mark = randomBytes(8).toString('hex');
  const CARBON = 'gemini-4-carbon';
  const HELIUM = 'gemini-helium';
  const MODELS = [
    { model: CARBON, thinking: 'medium', price: { input: 4, output: 20, cachedInput: 0.2 } },
    { model: HELIUM, thinking: 'xhigh', price: { input: 1.5, output: 7.5, cachedInput: 0.075 } },
  ] as const;
  let tmp: string;
  let cwd: string;
  let zen: Awaited<ReturnType<typeof recorder>>;
  let gemini: FakeGemini | null = null;

  beforeAll(async () => {
    tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai models ü-')));
    cwd = path.join(tmp, 'project');
    await fsp.mkdir(cwd);
    await fsp.writeFile(path.join(cwd, 'notes.txt'), 'the notes say seventeen\n');
    zen = await recorder();
  });
  afterEach(async () => {
    await gemini?.close();
    gemini = null;
    await expectNoSurvivors(mark);
  });
  afterAll(async () => {
    await zen?.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  /** A fake with both models, and the workspace's files pointing at it. */
  async function files(o: FakeGeminiOptions = {}): Promise<{ gemini: FakeGemini; config: string; run(args: string[]): Promise<Run> }> {
    const fake = (gemini = await startFakeGemini({ models: [CARBON, HELIUM], strict: true, ...o }));
    const dir = await fsp.mkdtemp(path.join(tmp, 'ai-files-'));
    const at = { model: CARBON, models: MODELS, baseUrl: `${fake.url}/v1beta`, keyFile: path.join(dir, 'ai.key') };
    const config = path.join(dir, 'opencode.json');
    const launcher = path.join(dir, 'opencode');
    await fsp.writeFile(at.keyFile, `${FAKE_GEMINI_KEY}\n`);
    await fsp.writeFile(config, JSON.stringify(aiOpencodeConfig({ ...at, thinking: 'medium', contextTokens: 1_048_576, maxOutputTokens: 32_000 })));
    await fsp.writeFile(launcher, aiOpencodeLauncher({ ...at, configPath: config }), { mode: 0o700 });
    return { gemini: fake, config, run: (args) => launchOpencode({ launcher, args, cwd, tmp, zenUrl: zen.url, mark }) };
  }
  const readNotes = () => ({ parts: [[{ functionCall: { id: 'call-1', name: 'read', args: { filePath: path.join(cwd, 'notes.txt') } }, thoughtSignature: 'ZmFrZS1zaWduYXR1cmU=' }]] });
  const levelOf = (body: unknown) => (body as { generationConfig?: { thinkingConfig?: { thinkingLevel?: string } } }).generationConfig?.thinkingConfig?.thinkingLevel;

  it.each([
    [CARBON, [], 'medium'],
    [HELIUM, [`--halugraph-model=${HELIUM}`], 'high'],
  ] as const)('a tool step on %s: the strict fake takes every request, and the file reaches the model', async (model, choice, level) => {
    const f = await files();
    f.gemini.script(readNotes());
    // a title of its own: no request for one takes the scripted answer
    const r = await f.run([...choice, 'run', '--title', 'notes', 'read notes.txt']);
    expect(r.status, `${r.stdout}\n${r.stderr}`.slice(-3000)).toBe(0);
    expect(r.stdout).toContain('Hello from the fake Gemini.');
    expect(f.gemini.requests.map((q) => [q.model, q.status, levelOf(q.body)])).toEqual([
      [model, 200, level],
      [model, 200, level],
    ]);
    expect(AI_KNOWN_LEVELS[model]).toContain(level);
    expect(JSON.stringify(f.gemini.requests[1].body)).toContain('the notes say seventeen');
    expect(zen.hits).toEqual([]);
  });

  it('a title is written by the cheaper model', async () => {
    const f = await files();
    const r = await f.run(['run', 'say hi']);
    expect(r.status, r.stderr.slice(-3000)).toBe(0);
    expect(new Set(f.gemini.requests.map((q) => q.model))).toEqual(new Set([CARBON, HELIUM]));
    expect(f.gemini.requests.every((q) => q.status === 200)).toBe(true);
  });

  it('a model that is not offered: nothing starts', async () => {
    const f = await files();
    const r = await f.run(['--halugraph-model=gemini-4-neon', 'run', 'say hi']);
    expect(r).toMatchObject({ status: 2, stdout: '' });
    expect(f.gemini.requests).toEqual([]);
  });

  it('a fact: OpenCode refuses thinkingLevel xhigh itself, so the file never has it', async () => {
    const f = await files();
    expect(await fsp.readFile(f.config, 'utf8')).not.toContain('"thinkingLevel":"xhigh"');
    const config = JSON.parse(await fsp.readFile(f.config, 'utf8'));
    config.provider.halugraph.models[HELIUM].options.thinkingConfig.thinkingLevel = 'xhigh';
    await fsp.writeFile(f.config, JSON.stringify(config));
    const r = await f.run([`--halugraph-model=${HELIUM}`, 'run', '--title', 'x', 'say hi']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid google provider options');
    expect(f.gemini.requests).toEqual([]);
  });

  it('a fact: OpenCode sends function calls and responses without an id', async () => {
    const f = await files({ requireCallIds: true });
    f.gemini.script(readNotes());
    await f.run(['run', '--title', 'notes', 'read notes.txt']);
    expect(f.gemini.requests.map((q) => q.status)).toEqual([200, 400]);
  });
});

/** A 1 x 1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe.skipIf(!OPENCODE || process.platform === 'win32')(`the local model with the real OpenCode${OPENCODE ? '' : SKIP_REASON}`, () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
  const mark = randomBytes(8).toString('hex');
  const LOCAL = `local-${HARNESS_AI_LOCAL.model}`;
  const hlogs: string[] = [];
  const CHOICE = `--halugraph-model=${LOCAL}`;
  const saved = { home: process.env.HALUGRAPH_HOME, agentPath: process.env.HALUGRAPH_AGENT_PATH };
  let h: CloudHarness;
  let tmp: string;
  let zen: Awaited<ReturnType<typeof recorder>>;
  let local: FakeLocalModel;
  let launcher: string;
  let cwd: string;
  const run = (args: string[], timeoutMs?: number) => launchOpencode({ launcher, args, cwd, tmp, zenUrl: zen.url, mark, timeoutMs });
  const gemini = () => h.ai!.gemini.requests;
  /** The requests of a test, titles apart: OpenCode asks for one without tools. */
  const steps = () => local.requests.filter((r) => Array.isArray(r.body.tools));
  const titles = () => local.requests.filter((r) => !Array.isArray(r.body.tools));

  beforeAll(async () => {
    tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai local ü-')));
    await fsp.mkdir(path.join(tmp, 'no-agents'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    process.env.HALUGRAPH_AGENT_PATH = path.join(tmp, 'no-agents');
    zen = await recorder();
    h = await startCloudHarness({ users: [ALICE], ...(await makeFakeBuilds(tmp)), ai: harnessAiModels({ local: HARNESS_AI_LOCAL }), log: (l) => hlogs.push(l) });
    local = h.ai!.local!;
    const alice = await h.signIn('alice');
    await createProject(alice, 'synth');
    await openProject(alice, 'synth', 180_000);
    launcher = path.join(h.dataDir, 'run', String(ALICE.id), 'ai-files', 'opencode');
    cwd = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects', 'synth');
    await fsp.writeFile(path.join(cwd, 'notes.txt'), 'the notes say seventeen\n');
    await fsp.writeFile(path.join(cwd, 'dot.png'), PNG);
  });
  afterAll(async () => {
    await h?.close();
    await zen?.close();
    for (const [k, v] of [
      ['HALUGRAPH_HOME', saved.home],
      ['HALUGRAPH_AGENT_PATH', saved.agentPath],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  });
  beforeEach(() => {
    local.requests.length = 0;
    gemini().length = 0;
    local.respond = null;
  });
  afterEach(async () => {
    await expectNoSurvivors(mark);
    expect(zen.hits).toEqual([]);
  });

  it('a tool step and a picture: both reach the local model; the title too; Google hears nothing', async () => {
    const read = (id: string, name: string) => ({ toolCalls: [{ id, name: 'read', args: { filePath: path.join(cwd, name) } }] });
    local.respond = (body) => (Array.isArray(body.tools) ? null : { chunks: ['A title'] });
    local.script([read('c1', 'notes.txt'), read('c2', 'dot.png')]);
    const r = await run([CHOICE, 'run', 'read notes.txt and look at dot.png']);
    expect(r.status, `${r.stdout}\n${r.stderr}`.slice(-4000)).toBe(0);
    expect(r.stdout).toContain('Hello from the fake local model.');
    expect(steps()).toHaveLength(3);
    const last = JSON.stringify(steps()[2].body);
    expect(last).toContain('the notes say seventeen');
    expect(last).toContain(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(titles()).toHaveLength(1);
    for (const q of local.requests) {
      expect(q.body).toMatchObject({ model: HARNESS_AI_LOCAL.model, chat_template_kwargs: { enable_thinking: Array.isArray(q.body.tools) } });
      expect(q.headers.authorization).toBeUndefined();
    }
    expect(gemini()).toEqual([]);
  });

  it('a session longer than the model takes: OpenCode compacts with the local model and goes on', async () => {
    let refused = 0;
    local.respond = (body) => (Array.isArray(body.tools) && refused++ === 0 ? contextError400() : null);
    const r = await run([CHOICE, 'run', '--title', 'x', 'say hi']);
    // the refused request, the summary (no tools), the session that goes on; `opencode run` ends with 1 after any error it showed
    expect(local.requests.map((q) => [Array.isArray(q.body.tools), q.sent !== '']), `${r.stdout}\n${r.stderr}`.slice(-3000)).toEqual([
      [true, false],
      [false, true],
      [true, true],
    ]);
    expect(r.stderr).toContain(`This session is longer than ${HARNESS_AI_LOCAL.name} takes.`);
    expect(gemini()).toEqual([]);
  });

  it('started without a name, it is Gemini, title included: the local model hears nothing', async () => {
    const r = await run(['run', 'say hi']);
    expect(r.status, r.stderr.slice(-3000)).toBe(0);
    expect(gemini().length).toBeGreaterThan(1);
    expect(local.requests).toEqual([]);
  });

  it('the computer is off: OpenCode says so and stops; Google is not asked instead', async () => {
    await local.power(false);
    try {
      await vi.waitFor(async () => expect(JSON.parse(await h.ai!.broker.control('{"verb":"hello"}')).local).toEqual({ state: 'off' }), 20_000);
      const r = await run([CHOICE, 'run', '--title', 'x', 'say hi']);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`${HARNESS_AI_LOCAL.name} cannot be reached right now: the computer it runs on may be off. Wait until it is back, or start a Gemini model in the Agent panel.`);
      expect(gemini()).toEqual([]);
    } finally {
      await local.power(true);
      await vi.waitFor(async () => expect(JSON.parse(await h.ai!.broker.control('{"verb":"hello"}')).local).toEqual({ state: 'ready' }), 20_000);
    }
  });

  /** OpenCode in a terminal; `home`: to go on with what an earlier one left there. */
  async function openWindow(args: string[], home: string) {
    const pty = await import('@lydell/node-pty');
    const p = pty.spawn(launcher, args, { cols: 120, rows: 40, cwd, env: { ...opencodeEnv(home, zen.url, mark), TERM: 'xterm-256color' } as Record<string, string> });
    const exited = new Promise<void>((r) => p.onExit(() => r()));
    let out = '';
    p.onData((d) => (out += d));
    return {
      out: () => out,
      /** Types and lets the window draw it: it takes no key while a dialog opens. */
      type: async (...keys: string[]) => {
        for (const k of keys) {
          p.write(k);
          await new Promise((r) => setTimeout(r, 1200));
        }
      },
      close: async () => {
        p.kill('SIGKILL');
        await exited;
        await expectNoSurvivors(mark);
      },
    };
  }
  // OpenCode is busy for up to a minute with the packages of a new home
  const until = (ok: () => void) => vi.waitFor(ok, { timeout: 120_000, interval: 100 });
  const newHome = () => fsp.mkdtemp(path.join(tmp, 'home-'));
  const GEMINI = '--halugraph-model=gemini-helium';
  /** How often `text` was sent to the local model and to Google. */
  const sentTo = (text: string) => [local.requests, gemini()].map((all) => all.filter((q) => JSON.stringify(q.body).includes(text)).length);
  /** A session in `home` started with `choice`, with a title of its own and one answer. */
  async function firstSession(home: string, choice: string) {
    local.respond = (body) => (Array.isArray(body.tools) ? null : { chunks: ['A title'] });
    const w = await openWindow([choice, '--prompt', 'the first words'], home);
    const [mine, answer] = choice === CHOICE ? [0, 'Hello from the fake local model.'] : [1, h.ai!.gemini.defaultText.slice(0, 20)];
    try {
      // the step and the title
      await until(() => expect(sentTo('the first words')[mine]).toBeGreaterThanOrEqual(2));
      await until(() => expect(w.out().includes(answer)).toBe(true));
      await w.type('');
    } finally {
      await w.close();
    }
    local.requests.length = 0;
    gemini().length = 0;
  }

  it.each([
    ['Gemini', 'the local model', GEMINI, CHOICE, [1, 0]],
    ['the local model', 'Gemini', CHOICE, GEMINI, [0, 1]],
  ])('a session of %s that goes on with %s, by name: there, and only there', async (_from, _to, before, after, want) => {
    const home = await newHome();
    await firstSession(home, before);
    const w = await openWindow([after, '--continue'], home);
    try {
      await until(() => expect(w.out().includes('the first words')).toBe(true));
      await w.type('', 'the second words', '\r');
      await until(() => expect(sentTo('the second words')).toEqual(want));
      expect(sentTo('')).toEqual(want);
      expect(sentTo('the first words')).toEqual(want);
    } finally {
      await w.close();
    }
  });

  it('started with the local model, neither /models nor an older session of Gemini leads to Google', async () => {
    const home = await newHome();
    await firstSession(home, GEMINI);
    const w = await openWindow([CHOICE], home);
    try {
      await until(() => expect(w.out().includes(HARNESS_AI_LOCAL.name)).toBe(true));
      await w.type('', '/models', '\r');
      expect(w.out().includes('halugraph AI, not at Google')).toBe(true);
      expect(w.out().includes('halugraph AI, at Google')).toBe(false);
      await w.type('\x1b', '/sessions', '\r', '\r');
      await until(() => expect(w.out().includes('the first words')).toBe(true));
      await w.type('the second words', '\r');
      await until(() => expect(sentTo('the second words')).toEqual([1, 0]));
      expect(sentTo('the first words')).toEqual([1, 0]);
      expect(gemini()).toEqual([]);
    } finally {
      await w.close();
    }
  });

  it('a fact: started with Gemini, an older session of the local model goes on with the local model', async () => {
    const home = await newHome();
    await firstSession(home, CHOICE);
    const w = await openWindow([GEMINI], home);
    try {
      await until(() => expect(w.out().includes('Gemini Helium')).toBe(true));
      await w.type('', '/sessions', '\r', '\r');
      await until(() => expect(w.out().includes('the first words')).toBe(true));
      await w.type('the second words', '\r');
      await until(() => expect(sentTo('the second words')).toEqual([1, 0]));
      expect(gemini()).toEqual([]);
    } finally {
      await w.close();
    }
  });

  it('started with Gemini, in its window: /models to the local model and back takes the whole session along both ways; Esc ends the request at the model server', async () => {
    const [toGemini, toLocal] = [1, 0];
    const w = await openWindow([GEMINI, '--prompt', 'what do the notes say'], await newHome());
    try {
      await until(() => expect(sentTo('what do the notes say')[toGemini]).toBeGreaterThanOrEqual(2));
      await until(() => expect(w.out().includes(h.ai!.gemini.defaultText.slice(0, 20))).toBe(true));
      const before = gemini().length;
      local.script({ toolCalls: [{ id: 'c1', name: 'read', args: { filePath: path.join(cwd, 'notes.txt') } }] });
      await w.type('/models', '\r');
      // the headings say where each model runs
      expect(w.out().includes('halugraph AI, not at Google')).toBe(true);
      expect(w.out().includes('halugraph AI, at Google')).toBe(true);
      await w.type(HARNESS_AI_LOCAL.name, '\r', 'and not at Google', '\r');
      await until(() => expect(steps().filter((q) => q.ended)).toHaveLength(2));
      for (const text of ['what do the notes say', 'and not at Google', 'the notes say seventeen']) expect(JSON.stringify(steps()[1].body), text).toContain(text);
      expect(gemini()).toHaveLength(before);
      expect(sentTo('and not at Google')[toLocal]).toBe(2);

      // a second Enter: the default of the model's variants
      await w.type('/models', '\r', 'Carbon', '\r', '\r', 'and in Gemini', '\r');
      await until(() => expect(gemini()).toHaveLength(before + 1));
      expect(gemini().at(-1)).toMatchObject({ model: 'gemini-4-carbon', status: 200 });
      const toGoogle = JSON.stringify(gemini().at(-1)!.body);
      for (const text of ['what do the notes say', 'the notes say seventeen', 'and in Gemini']) expect(toGoogle).toContain(text);

      local.script({ hold: true });
      await w.type('/models', '\r', HARNESS_AI_LOCAL.name, '\r', 'and back', '\r');
      await until(() => expect(steps()).toHaveLength(3));
      const back = JSON.stringify(steps()[2].body.messages);
      for (const text of ['the notes say seventeen', 'and in Gemini', h.ai!.gemini.defaultText, 'and back']) expect(back).toContain(text);
      expect(gemini()).toHaveLength(before + 1);
      expect(local.running).toBe(1);
      await w.type('\x1b', '\x1b');
      await until(() => expect([local.running, steps()[2].aborted]).toEqual([0, true]));
    } finally {
      await w.close();
    }
  });
});
