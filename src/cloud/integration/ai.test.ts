/**
 * halugraph AI end to end (spec §13.17, §13.11): the harness with `ai: true` — the gateway, the broker in
 * process with the fake Gemini, the `process` backend's real supervisor (its forwarder on 127.0.0.1 and the files in
 * `data_dir/run/<id>/ai-files/`) and real project servers. A request goes the way OpenCode's would: to the
 * `baseURL` of the workspace's `opencode.json` with the key of its `{file:}` reference.
 *
 *  1. a project's `GET /api/agents/available` (through the gateway) offers halugraph AI; the three files exist, the
 *     key is `aiKeyOf(workspace key)` (0600), the config names the forwarder;
 *  2. an OpenCode-shaped stream → the fake got the rewritten body (thinking medium, no `thinkingBudget`, the output
 *     capped at 32 000, `labels.safety_identifier`) with the fake's key and nothing of the client's; the client got
 *     the events; `/me` shows the cost;
 *  3. bob's key on alice's forwarder → 403 `key`;
 *  4. a usage of $4.95 → the next request 403 `budget-user` (the approved text); `/me`'s problem; the audit has
 *     `ai-budget-used-up` once (ok);
 *  5. a broker restart mid-day: the usage stays, the socket is back from `attachments.json` before any sync;
 *  6. a broker without the socket (its state lost, no sync yet) → the forwarder's 503 `unreachable`; the gateway's
 *     next sync brings it back;
 *  7. a workspace stop → the socket goes;
 *  8. a day roll on the harness clock → `ai-usage` audit lines; the new day at $0.
 *
 * Never a real call: the only upstream is the fake Gemini on 127.0.0.1 (the harness refuses a Gemini key in its
 * environment). The workspaces' agent detection looks only into a folder holding the repository's fake `opencode`
 * (`HALUGRAPH_AGENT_PATH`, e2e/fake-agents/fake-agent.mjs: version 1.18.34) — halugraph AI is offered on a found
 * OpenCode; no real agent CLI of the machine is ever run.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AI_BUDGET_USER_TEXT, AI_REFUSALS } from '../../shared/halugraphAi';
import { aiSocketPath } from '../ai/protocol';
import { aiKeyOf } from '../aiKey';
import { FAKE_GEMINI_KEY } from '../testing/fakeGemini';
import { fileURLToPath } from 'node:url';
import { createProject, descendantProcesses, eventually, makeFakeBuilds, openProject, startCloudHarness, type CloudHarness, type HarnessSession } from '../testing/harness';

/** The repository's fake agent CLI (e2e/fake-agents/): what the workspaces find as `opencode`. */
const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'e2e', 'fake-agents', 'fake-agent.mjs');

const skip = process.platform === 'win32';
const ALICE = { id: 4101, login: 'alice' };
const BOB = { id: 4102, login: 'bob' };
const DAY_MS = 86_400_000;

interface Forwarder {
  port: number;
  key: string;
  baseUrl: string;
  config: { provider: { halugraph: { options: { baseURL: string; apiKey: string } } } };
}

/** One request to a forwarder on 127.0.0.1 → status, headers and the whole body. */
function post(port: number, p: string, body: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, agent: false, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe.skipIf(skip)('halugraph AI end to end (spec §13.17) — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let bob: HarnessSession;
  let aliceTok: string;
  let offset = 0;
  const saved = { home: process.env.HALUGRAPH_HOME, agentPath: process.env.HALUGRAPH_AGENT_PATH };
  const runOf = (id: number) => path.join(h.dataDir, 'run', String(id));
  const filesOf = (id: number) => path.join(runOf(id), 'ai-files');
  const socketOf = async (id: number) => aiSocketPath(h.config, { userId: id, seq: (await h.gateway.deps.users.get(id))!.seq });

  async function forwarder(id: number): Promise<Forwarder> {
    const config = JSON.parse(await fsp.readFile(path.join(filesOf(id), 'opencode.json'), 'utf8'));
    const baseUrl: string = config.provider.halugraph.options.baseURL;
    const keyRef: string = config.provider.halugraph.options.apiKey;
    const keyFile = /^\{file:(.+)\}$/.exec(keyRef)?.[1];
    expect(keyFile, keyRef).toBeDefined();
    const key = (await fsp.readFile(keyFile!, 'utf8')).trim();
    return { port: Number(new URL(baseUrl).port), key, baseUrl, config };
  }

  const streamPath = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
  const opencodeBody = (text: string) =>
    JSON.stringify({
      contents: [{ role: 'user', parts: [{ text }] }],
      systemInstruction: { parts: [{ text: 'You are OpenCode.' }] },
      generationConfig: { maxOutputTokens: 64_000, thinkingConfig: { thinkingBudget: 2048, includeThoughts: true } },
    });

  const auditOf = async (event: string) => (await h.gateway.deps.audit.read(undefined, 2000)).entries.filter((e) => e.event === event).reverse();
  const userAnswer = async (id: number) => JSON.parse(await h.ai!.broker.control(JSON.stringify({ verb: 'user', userId: id, budgetMicroUsd: 5_000_000 })));

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai e2e ü-'));
    // only the fake opencode: halugraph AI is offered on a found, current OpenCode
    const agents = path.join(tmp, 'agents');
    await fsp.mkdir(agents);
    await fsp.writeFile(path.join(agents, 'opencode'), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_AGENT}' opencode "$@"\n`, { mode: 0o755 });
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    process.env.HALUGRAPH_AGENT_PATH = agents;
    h = await startCloudHarness({ users: [ALICE, BOB], ...(await makeFakeBuilds(tmp)), ai: true, clock: { now: () => Date.now() + offset } });
    alice = await h.signIn('alice');
    bob = await h.signIn('bob');
    await createProject(alice, 'synth');
    await createProject(bob, 'synth');
    aliceTok = (await openProject(alice, 'synth', 180_000)).terminalToken;
    await openProject(bob, 'synth', 180_000);
  }, 300_000);

  afterAll(async () => {
    await h?.close();
    for (const [k, v] of [
      ['HALUGRAPH_HOME', saved.home],
      ['HALUGRAPH_AGENT_PATH', saved.agentPath],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js/.test(p.args))).toEqual([]);
  }, 60_000);

  it('a project offers halugraph AI; the three files exist; the key is the derived one (0600); the config names the forwarder', async () => {
    const av = await alice.get('/alice/synth/api/agents/available?refresh=1', { 'x-halugraph-terminal-token': aliceTok });
    expect(av.status, av.text).toBe(200);
    const opencode = (av.json().agents as { id: string; halugraphAi?: unknown }[]).find((a) => a.id === 'opencode');
    expect(opencode?.halugraphAi).toEqual({ model: 'gemini-3.8-flash' });
    for (const f of ['ai.key', 'opencode.json', 'opencode']) expect(fs.existsSync(path.join(filesOf(ALICE.id), f)), f).toBe(true);
    expect(fs.statSync(path.join(filesOf(ALICE.id), 'ai.key')).mode & 0o777).toBe(0o600);
    const workspaceKey = (await fsp.readFile(path.join(runOf(ALICE.id), 'workspace.key'), 'utf8')).trim();
    const fw = await forwarder(ALICE.id);
    expect(fw.key).toBe(aiKeyOf(workspaceKey));
    expect(fw.key).not.toBe(workspaceKey);
    expect(fw.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1beta$/);
    expect(fw.config).toMatchObject({ model: 'halugraph/gemini-3.8-flash', enabled_providers: ['halugraph'], disabled_providers: ['opencode'] });
  }, 120_000);

  it("an OpenCode-shaped stream reaches the fake rewritten, with the fake's key and nothing of the client's; the events come back; /me shows the cost", async () => {
    const fw = await forwarder(ALICE.id);
    const before = h.ai!.gemini.requests.length;
    const r = await post(fw.port, streamPath, opencodeBody('hello'), { 'x-goog-api-key': fw.key, 'x-opencode-session-id': 'ses_123', 'user-agent': 'ai-sdk/google' });
    expect(r.status, r.text).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/event-stream/);
    expect(r.text).toContain(h.ai!.gemini.defaultText.split(' ')[0]);
    const seen = h.ai!.gemini.requests.slice(before);
    expect(seen).toHaveLength(1);
    const g = seen[0];
    expect(g.rpc).toBe('streamGenerateContent');
    expect(g.query).toEqual({ alt: 'sse' });
    expect(g.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect(g.headers['x-opencode-session-id']).toBeUndefined();
    expect(g.headers['user-agent']).toMatch(/^halugraph-ai\//);
    const body = g.body as { generationConfig: Record<string, unknown>; labels?: Record<string, string>; store?: unknown };
    expect(body.generationConfig.maxOutputTokens).toBe(32_000);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium', includeThoughts: true });
    expect(JSON.stringify(body)).not.toContain('thinkingBudget');
    expect(body.labels?.safety_identifier).toMatch(/^hlg-[0-9a-f]{24}$/);
    expect(body.store).toBe(false);
    // /me (cached 5 s per user) shows the cost of the fake's default usage
    const used = await eventually(async () => {
      const me = (await alice.get('/_/api/me')).json();
      return me.ai?.usedMicroUsd > 0 ? me.ai.usedMicroUsd : undefined;
    }, 15_000);
    expect(used).toBeGreaterThan(0);
    // the use per model, all of it on the one model
    const overview = JSON.parse(await h.ai!.broker.control(JSON.stringify({ verb: 'overview' })));
    expect(overview.models).toEqual([{ model: 'gemini-3.8-flash', thinking: 'medium', microUsd: overview.usedMicroUsd, requests: overview.requests }]);
  }, 120_000);

  it("bob's key on alice's forwarder → 403 key", async () => {
    const fw = await forwarder(ALICE.id);
    const bobs = await forwarder(BOB.id);
    expect(bobs.key).not.toBe(fw.key);
    const r = await post(fw.port, streamPath, opencodeBody('x'), { 'x-goog-api-key': bobs.key });
    expect(r.status).toBe(403);
    expect(JSON.parse(r.text).error).toMatchObject({ code: 403, status: 'PERMISSION_DENIED', message: AI_REFUSALS.key.text, details: [{ reason: 'cloud-ai-key', domain: 'halugraph' }] });
  }, 60_000);

  it('a usage of $4.95 → the next request 403 budget-user (the approved text); /me says so; ai-budget-used-up once (ok)', async () => {
    const fw = await forwarder(ALICE.id);
    // $4.95 of input at $0.75 per 1M tokens
    h.ai!.gemini.script({ usage: { promptTokenCount: 6_600_000, candidatesTokenCount: 0, totalTokenCount: 6_600_000 } });
    expect((await post(fw.port, streamPath, opencodeBody('expensive'), { 'x-goog-api-key': fw.key })).status).toBe(200);
    const refused = await post(fw.port, streamPath, opencodeBody('more'), { 'x-goog-api-key': fw.key });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text).error).toMatchObject({ message: AI_BUDGET_USER_TEXT, details: [{ reason: 'cloud-ai-budget-user' }] });
    expect(refused.headers['retry-after']).toBeUndefined();
    const me = await eventually(async () => {
      const m = (await alice.get('/_/api/me')).json();
      return m.ai?.problem?.code === 'budget-user' ? m : undefined;
    }, 15_000);
    expect(me.ai.problem.text).toBe(AI_BUDGET_USER_TEXT);
    h.gateway.deps.ai!.requestSync();
    const lines = await eventually(async () => {
      const l = (await auditOf('ai-budget-used-up')).filter((e) => e.target === 'alice');
      return l.length > 0 ? l : undefined;
    }, 15_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: 'ok', actor: { id: ALICE.id, login: 'alice' } });
    // more syncs never repeat it
    h.gateway.deps.ai!.requestSync();
    await new Promise((r) => setTimeout(r, 1_000));
    expect((await auditOf('ai-budget-used-up')).filter((e) => e.target === 'alice')).toHaveLength(1);
  }, 120_000);

  it('a broker restart mid-day keeps the usage, and the socket is back from attachments.json before any sync', async () => {
    const before = await userAnswer(ALICE.id);
    expect(before.usedMicroUsd).toBeGreaterThan(4_900_000);
    const sock = await socketOf(ALICE.id);
    await h.ai!.restartBroker();
    // at once: no sync can have reached the new broker yet (the harness hands it to the gateway's client only now, and
    // createAiBroker reconciles from attachments.json before it resolves)
    expect(fs.existsSync(sock)).toBe(true);
    const after = await userAnswer(ALICE.id);
    expect(after.usedMicroUsd).toBe(before.usedMicroUsd);
  }, 60_000);

  it("a broker without the socket (its state lost, no sync yet) → the forwarder's 503 unreachable; the gateway's next sync brings it back", async () => {
    const fw = await forwarder(BOB.id);
    const sock = await socketOf(BOB.id);
    await fsp.rm(path.join(h.ai!.stateDir, 'attachments.json'), { force: true });
    // close and reopen without the state: no listener for anybody until the gateway syncs
    await h.ai!.restartBroker();
    expect(fs.existsSync(sock)).toBe(false);
    const r = await post(fw.port, streamPath, opencodeBody('x'), { 'x-goog-api-key': fw.key });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.text).error).toMatchObject({ message: AI_REFUSALS.unreachable.text, details: [{ reason: 'cloud-ai-unreachable' }] });
    h.gateway.deps.ai!.requestSync();
    await eventually(async () => (fs.existsSync(sock) ? true : undefined), 10_000);
    expect((await post(fw.port, streamPath, opencodeBody('back'), { 'x-goog-api-key': fw.key })).status).toBe(200);
  }, 60_000);

  it('a workspace stop → its socket goes', async () => {
    const sock = await socketOf(BOB.id);
    expect(fs.existsSync(sock)).toBe(true);
    await h.gateway.deps.workspaces.stop(BOB.id, 'user');
    await eventually(async () => (fs.existsSync(sock) ? undefined : true), 15_000);
  }, 60_000);

  it('a day roll on the harness clock → ai-usage lines for the day that ended; the new day at $0', async () => {
    const now = Date.now() + offset;
    offset += Math.floor(now / DAY_MS) * DAY_MS + DAY_MS + 60_000 - now;
    // the broker rolls on its 60 s timer or the next request; ask with a request on alice's forwarder
    const fw = await forwarder(ALICE.id);
    await post(fw.port, streamPath, opencodeBody('a new day'), { 'x-goog-api-key': fw.key }).catch(() => undefined);
    h.gateway.deps.ai!.requestSync();
    const lines = await eventually(async () => {
      h.gateway.deps.ai!.requestSync();
      const l = await auditOf('ai-usage');
      return l.some((e) => e.target === 'alice') ? l : undefined;
    }, 20_000);
    expect(lines.find((e) => e.target === 'alice')).toMatchObject({ result: 'ok', actor: { id: ALICE.id, login: 'alice' } });
    const today = await userAnswer(ALICE.id);
    expect(today.usedMicroUsd).toBeLessThan(200_000);
  }, 120_000);
});
