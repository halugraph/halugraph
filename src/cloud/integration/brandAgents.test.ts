/**
 * *(brands, spec §13.18)* A brand's `agents` list end to end: the harness with a pack that lists `site` and `claude`, halugraph AI on
 * (the fake Gemini), the `process` backend's real supervisor and project server.
 *
 *  1. the project page, `GET /api/agents/available` and `POST /api/agents/launch` follow the list; a refusal starts nothing;
 *  2. the pack loses `site` and only the gateway restarts: the broker, still on the old list, closes the workspace's listener;
 *  3. the broker restarts too: the paid AI is off everywhere (`/me`, the broker, the workspace's files), nothing reaches Google's
 *     stand-in, and a page of the new gateway names only what is left.
 *
 * No agent CLI runs: only refused launches are sent, and detection looks into a folder with the repository's fakes.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFERED_META } from '../../shared/api';
import { createProject, eventually, makeFakeBuilds, openProject, startCloudHarness, type CloudHarness, type HarnessSession } from '../testing/harness';
import { packCopy, type PackCopy } from '../testing/samplePack';

const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'e2e', 'fake-agents', 'fake-agent.mjs');
const ALICE = { id: 4201, login: 'alice' };

describe.skipIf(process.platform === 'win32')('the AIs a brand offers, end to end (spec §13.18) — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let pack: PackCopy;
  let alice: HarnessSession;
  const saved = { HALUGRAPH_HOME: process.env.HALUGRAPH_HOME, HALUGRAPH_AGENT_PATH: process.env.HALUGRAPH_AGENT_PATH };
  const list = (html: string) => new RegExp(`<meta name="${OFFERED_META}" content="([^"]*)">`).exec(html)?.[1];
  const filesOf = () => path.join(h.dataDir, 'run', String(ALICE.id), 'ai-files');

  /** The project's page, what its server finds, and the answers to a launch of each AI. */
  async function seen() {
    const { page, terminalToken } = await openProject(alice, 'synth', 180_000);
    const token = { 'x-halugraph-terminal-token': terminalToken };
    const launch = (body: object) => alice.post('/alice/synth/api/agents/launch', { cols: 80, rows: 24, ...body }, token);
    const available = (await alice.get('/alice/synth/api/agents/available?refresh=1', token)).json() as { agents: { id: string; found: boolean; halugraphAi?: object }[]; offered?: string[] };
    return { page: list(page.text), available, launch };
  }

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg brand e2e ü-'));
    const agents = path.join(tmp, 'agents');
    await fsp.mkdir(agents);
    for (const id of ['claude', 'codex', 'opencode']) await fsp.writeFile(path.join(agents, id), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_AGENT}' ${id} "$@"\n`, { mode: 0o755 });
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    process.env.HALUGRAPH_AGENT_PATH = agents;
    pack = await packCopy((y) => `${y}\nagents: [site, claude]\n`);
    h = await startCloudHarness({ users: [ALICE], ...(await makeFakeBuilds(tmp)), ai: true, config: { brandDir: pack.dir } });
    alice = await h.signIn('alice');
    await createProject(alice, 'synth');
  }, 300_000);

  afterAll(async () => {
    await h?.close();
    await pack?.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  }, 60_000);

  it('the page, the detection and the launcher follow the list; a refused launch opens no terminal', async () => {
    const s = await seen();
    expect(s.page).toBe('site claude');
    expect(s.available.offered).toEqual(['site', 'claude']);
    expect(s.available.agents.map((a) => [a.id, a.found, !!a.halugraphAi])).toEqual([['claude', true, false], ['opencode', true, true]]);
    const codex = await s.launch({ agent: 'codex' });
    expect([codex.status, codex.json()]).toEqual([409, { error: 'Codex is not offered on this site', hint: 'Choose one of: halugraph AI, Claude Code.' }]);
    const own = await s.launch({ agent: 'opencode' });
    expect([own.status, own.json().error]).toEqual([409, 'OpenCode with your own AI is not offered on this site']);
    expect((await alice.get('/alice/synth/api/state')).json().terminals ?? []).toEqual([]);
    expect((await alice.get('/_/api/me')).json().ai).toMatchObject({ model: 'gemini-3.8-flash' });
    expect(fs.existsSync(path.join(filesOf(), 'opencode.json'))).toBe(true);
  }, 240_000);

  it('site taken out of the pack, the services restarted: the paid AI is off for everybody', async () => {
    const config = JSON.parse(await fsp.readFile(path.join(filesOf(), 'opencode.json'), 'utf8')) as { provider: { halugraph: { options: { baseURL: string } } } };
    const key = (await fsp.readFile(path.join(filesOf(), 'ai.key'), 'utf8')).trim();
    const yaml = path.join(pack.dir, 'brand.yaml');
    await fsp.writeFile(yaml, (await fsp.readFile(yaml, 'utf8')).replace('agents: [site, claude]', 'agents: [claude]'));
    /** A request with the key and address a workspace still has → its status, 0 without an answer. */
    const ask = () =>
      new Promise<number>((resolve) => {
        const u = new URL(`${config.provider.halugraph.options.baseURL}/models/gemini-3.8-flash:streamGenerateContent?alt=sse`);
        const req = http.request(u, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'x-goog-api-key': key } }, (res) => resolve(res.resume().statusCode ?? 0));
        req.on('error', () => resolve(0));
        req.end(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }));
      });
    const brokerState = async () => JSON.parse(await h.ai!.broker.control(JSON.stringify({ verb: 'hello' }))).state;
    expect(await ask()).toBe(200);

    // only the gateway restarted: the broker still has the old list, but no workspace reaches it
    await h.restartGateway();
    await eventually(async () => ((await ask()) !== 200 ? true : undefined), 30_000);
    expect(await brokerState()).toEqual({ on: true });
    const closed = h.ai!.gemini.requests.length;
    expect([0, 403, 503]).toContain(await ask());
    expect(h.ai!.gemini.requests.length).toBe(closed);
    await h.ai!.restartBroker();

    // the workspace still runs as the old gateway started it: its page already names only what is left
    expect((await seen()).page).toBe('claude');
    expect((await alice.get('/_/api/me')).json()).not.toHaveProperty('ai');
    expect(await brokerState()).toEqual({ on: false, reason: 'the brand does not list site' });

    // a request with the old key and address does not get to Google
    const before = h.ai!.gemini.requests.length;
    expect([0, 403, 503]).toContain(await ask());
    expect(h.ai!.gemini.requests.length).toBe(before);

    // the next start of the workspace has neither the files nor the offer
    expect((await alice.post('/_/api/workspace/stop')).status).toBeLessThan(300);
    await eventually(async () => ((await alice.get('/_/api/me')).json().workspace?.status === 'stopped' ? true : undefined), 60_000);
    const s = await seen();
    expect(s.available.offered).toEqual(['claude']);
    expect(s.available.agents.map((a) => a.id)).toEqual(['claude']);
    const site = await s.launch({ agent: 'opencode', ai: 'halugraph' });
    expect([site.status, site.json()]).toEqual([409, { error: 'This AI is not offered on this site', hint: 'Choose one of: Claude Code.' }]);
    expect(fs.existsSync(path.join(filesOf(), 'opencode.json'))).toBe(false);
  }, 300_000);
});
