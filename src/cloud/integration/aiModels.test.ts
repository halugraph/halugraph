/**
 * halugraph AI with two models end to end (spec §13.17): the harness with `harnessAiModels()`, the real supervisor and project server,
 * the fake `opencode` of e2e/fake-agents in a real terminal, and the strict fake Gemini. A workspace that offers Gemini Helium and
 * Gemini 4 Carbon is asked for Carbon, by itself (`auto`) and then by hand for the default: each request reaches its own model.
 *
 * And with a local model beside them (`HARNESS_AI_LOCAL`, the fake model server): asked for by hand, with Google's budget used up, with its
 * computer off, and with a workspace that no longer offers it.
 *
 * Never a real call and never a real agent: the launch waits for the detection to name the fake.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentCliInfo, TerminalInfo } from '../../shared/types';
import { fakeAgentsEnv } from '../dev';
import { createProject, eventually, HARNESS_AI_LOCAL, harnessAiModels, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const HELIUM = 'gemini-helium';
const CARBON = 'gemini-4-carbon';

describe.skipIf(process.platform !== 'linux')('halugraph AI with two models, end to end (spec §13.17)', () => {
  it('/me and the workspace list both; a launch with aiModel, also an automatic one, reaches that model; without it the default', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-aim-'));
    const home = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    const h = await startCloudHarness({ users: [{ id: 4301, login: 'alice' }], ...(await makeFakeBuilds(tmp)), ai: harnessAiModels(), workspaceEnv: fakeAgentsEnv(ROOT, process.env.PATH) });
    try {
      const alice = await h.signIn('alice');
      expect((await alice.get('/_/api/me')).json().ai).toMatchObject({
        model: HELIUM,
        models: [
          { model: HELIUM, thinking: 'medium', costFactor: 1 },
          { model: CARBON, thinking: 'medium', note: 'strongest reasoning', costFactor: 2.7 },
        ],
      });
      await createProject(alice, 'synth');
      const { terminalToken } = await openProject(alice, 'synth', 180_000);
      const page = (method: string, to: string, body?: object) =>
        h.request({ method, path: `/alice/synth/api/${to}`, cookie: alice.cookie, headers: { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-halugraph-terminal-token': terminalToken }, ...(body ? { body: JSON.stringify(body) } : {}) });

      const available = (await page('GET', 'agents/available?refresh=1')).json() as { agents: AgentCliInfo[]; autoStart?: true };
      const opencode = available.agents.find((a) => a.id === 'opencode')!;
      expect(opencode.path).toMatch(/fake-agents\/opencode$/);
      expect(opencode.halugraphAi).toEqual({ model: HELIUM, models: [HELIUM, CARBON] });
      expect(available.autoStart).toBe(true);

      const asked = () => h.ai!.gemini.requests.filter((r) => r.rpc === 'streamGenerateContent').map((r) => [r.path.split('/').at(-1), r.status]);
      const launch = async (over: object) => {
        const r = await page('POST', 'agents/launch', { agent: 'opencode', ai: 'halugraph', cols: 100, rows: 30, ...over });
        expect(r.status, r.text).toBe(200);
        return r.json() as { terminal: TerminalInfo; aiModel?: string };
      };
      const first = await launch({ auto: true, aiModel: CARBON });
      expect(first).toMatchObject({ aiModel: CARBON, terminal: { ai: 'halugraph', auto: true, aiModel: CARBON } });
      await eventually(async () => (asked().length === 1 ? true : undefined), 60_000);
      expect(asked()).toEqual([[`${CARBON}:streamGenerateContent`, 200]]);
      const terminals = (await page('GET', 'terminals')).json() as { terminals: TerminalInfo[] };
      expect(terminals.terminals.find((t) => t.id === first.terminal.id)?.aiModel).toBe(CARBON);

      expect((await launch({})).terminal).toMatchObject({ aiModel: HELIUM });
      await eventually(async () => (asked().length === 2 ? true : undefined), 60_000);
      expect(asked()[1]).toEqual([`${HELIUM}:streamGenerateContent`, 200]);
    } finally {
      await h.close();
      if (home === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = home;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }, 300_000);

  it('the local model: offered last and apart, started by hand only, by its own provider; a used-up budget at Google does not touch it, a computer that is off starts nothing at Google', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-aim-'));
    const home = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    const h = await startCloudHarness({ users: [{ id: 4301, login: 'alice' }], ...(await makeFakeBuilds(tmp)), ai: harnessAiModels({ local: HARNESS_AI_LOCAL }), workspaceEnv: fakeAgentsEnv(ROOT, process.env.PATH) });
    const LOCAL = 'local-test-35b';
    try {
      const local = h.ai!.local!;
      const google = () => h.ai!.gemini.requests.length;
      const alice = await h.signIn('alice');
      const me = async () => (await alice.get('/_/api/me')).json().ai;
      await eventually(async () => ((await me()).local.state === 'ready' ? true : undefined), 30_000);
      expect(await me()).toMatchObject({ model: HELIUM, models: [{ model: HELIUM }, { model: CARBON }], local: { model: LOCAL, name: 'Test 35B', state: 'ready' } });
      await createProject(alice, 'synth');
      const { terminalToken } = await openProject(alice, 'synth', 180_000);
      const page = (method: string, to: string, body?: object) =>
        h.request({ method, path: `/alice/synth/api/${to}`, cookie: alice.cookie, headers: { origin: h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-halugraph-terminal-token': terminalToken }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const launch = (over: object) => page('POST', 'agents/launch', { agent: 'opencode', ai: 'halugraph', cols: 100, rows: 30, ...over });

      const available = (await page('GET', 'agents/available?refresh=1')).json() as { agents: AgentCliInfo[] };
      expect(available.agents.find((a) => a.id === 'opencode')!.halugraphAi).toEqual({ model: HELIUM, models: [HELIUM, CARBON], local: { model: LOCAL, name: 'Test 35B' } });

      const auto = await launch({ auto: true, aiModel: LOCAL });
      expect([auto.status, auto.json()]).toMatchObject([409, { code: 'auto-start-refused' }]);
      const unknown = await launch({ aiModel: 'local-other' });
      expect(unknown.status).toBe(409);

      // Google's budget for the day is used up: only Gemini stops
      h.ai!.gemini.script({ usage: { promptTokenCount: 1_000_000, candidatesTokenCount: 600_000 } });
      expect((await launch({})).status).toBe(200);
      await eventually(async () => ((await me()).problem?.code === 'budget-user' ? true : undefined), 60_000);
      const spent = (await me()).usedMicroUsd;
      const before = google();
      const started = await launch({ aiModel: LOCAL });
      expect(started.status, started.text).toBe(200);
      expect(started.json()).toMatchObject({ aiModel: LOCAL, terminal: { ai: 'halugraph', aiModel: LOCAL } });
      await eventually(async () => (local.requests.length === 1 ? true : undefined), 60_000);
      expect(google()).toBe(before);
      expect(await me()).toMatchObject({ usedMicroUsd: spent, problem: { code: 'budget-user' }, local: { state: 'ready' } });

      // the computer is off: said on /me; a start gets the broker's refusal in its terminal, and Google hears nothing
      await local.power(false);
      await eventually(async () => ((await me()).local.state === 'off' ? true : undefined), 30_000);
      expect((await launch({ aiModel: LOCAL })).status).toBe(200);
      await eventually(async () => ((await me()).local.lastError ? true : undefined), 60_000);
      expect((await me()).local.lastError.text).toContain('Test 35B cannot be reached right now');
      await local.power(true);
      await eventually(async () => ((await me()).local.state === 'ready' ? true : undefined), 30_000);
      expect(google()).toBe(before);
    } finally {
      await h.close();
      if (home === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = home;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }, 300_000);
});
