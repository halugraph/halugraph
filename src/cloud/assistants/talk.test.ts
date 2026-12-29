/**
 * The tools with a real workspace, project server and python client (spec §13.19): the whole conversation of `assistant:try --talk` with
 * the fake agent, and a workspace that falls asleep although an assistant keeps asking.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { talk, tryAssistant } from '../../../scripts/assistant-try.mjs';
import { fakeAgentsEnv } from '../dev';
import { createProject, eventually, openProject } from '../testing/harness';
import { startAssistantsKit } from './testAssistants';
import { callTool } from './testProject';

const skip = process.platform !== 'linux'; // cloud mode is Linux-only (spec §13)
const ROOT = path.resolve(__dirname, '..', '..', '..');

describe.skipIf(skip)('an assistant and a real project', () => {
  it('the whole conversation, with a fake agent', async () => {
    const k = await startAssistantsKit({ auth: 'github', assistants: { clients: ['local'], extra: [] }, harness: { workspaceEnv: fakeAgentsEnv(ROOT, process.env.PATH) } });
    try {
      const lines: string[] = [];
      await tryAssistant({ site: k.h.url, talk: true, out: (l) => lines.push(l) });
      expect(lines.at(-1)).toBe('disconnected');
      const events = (await k.audit()).map((e) => `${e.event} ${e.result}`);
      expect(events.filter((e) => e.startsWith('assistant-opened'))).toEqual(['assistant-opened ok', 'assistant-opened ok']);
      expect(events.filter((e) => e.startsWith('assistant-sent'))).toHaveLength(5);
      expect(events.filter((e) => e.startsWith('assistant-answered'))).toEqual(['assistant-answered ok']);
      // what was said is in no log, and the notes went with the connection
      expect(JSON.stringify([await k.audit(), k.logs])).not.toMatch(/higher|Double jump|old levels/i);
      expect(await fsp.readdir(path.join(k.folder(), 'notes'))).toEqual([]);
    } finally {
      await k.close();
    }
  }, 240_000);

  it('asking keeps no workspace awake; the note of the idle stop answers afterwards', async () => {
    const k = await startAssistantsKit({ config: { idle: { stopAfterMin: 0.1, unattendedMaxH: 8 } }, harness: { idleIntervalMs: 500 } });
    try {
      const bob = await k.h.signIn('bob');
      await createProject(bob, 'garden');
      const { access_token: token } = await k.connect(bob);
      const call = (name: string, args = {}) => callTool(k, token, name, args);
      expect((await call('ws_open', { project: 'garden' })).data.state).toBe('open');
      expect((await call('ws_send', { project: 'garden', text: 'Water the roses' })).data.state).toBe('queued');
      const end = Date.now() + 60_000;
      let r = await call('ws_status', { project: 'garden' });
      expect(r.data.open).toBe(true);
      while (r.data.open && Date.now() < end) {
        await new Promise((x) => setTimeout(x, 700));
        r = await call('ws_status', { project: 'garden' });
      }
      expect(r.data).toMatchObject({ open: false, my_messages: [{ state: 'lost' }] });
      await vi.waitFor(() => expect(k.h.gateway.deps.workspaces.status(k.service().store.all()[0].userId).status).toBe('stopped'), 20_000);
      expect((await call('ws_status', { project: 'garden' })).speech).toMatch(/^Your workspace is asleep\. I last looked .* Your last message was not finished\./);
    } finally {
      await k.close();
    }
  }, 180_000);

  it('an agent that goes while its question is open, and a message that was lost: nothing is said to be taken that is not', async () => {
    const k = await startAssistantsKit({ harness: { workspaceEnv: fakeAgentsEnv(ROOT, process.env.PATH) } });
    try {
      const bob = await k.h.signIn('bob');
      await createProject(bob, 'garden');
      const { access_token: token } = await k.connect(bob);
      const call = (name: string, args = {}) => callTool(k, token, name, { project: 'garden', ...args });
      expect((await call('ws_open')).data.state).toBe('open');
      const { terminalToken } = await openProject(bob, 'garden');
      const page = (method: string, to: string, body?: object) =>
        k.h.request({ method, path: to, cookie: bob.cookie, headers: { origin: k.h.url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-halugraph-terminal-token': terminalToken }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const { agents } = (await page('GET', '/bob/garden/api/agents/available')).json() as { agents: { id: string; path?: string }[] };
      expect(agents.find((a) => a.id === 'claude')?.path).toMatch(/fake[ -]agents\/claude$/); // never a real one
      expect((await call('ws_send', { text: 'Add a level and build it' })).data.state).toBe('queued');
      const launched = await page('POST', '/bob/garden/api/agents/launch', { agent: 'claude', cols: 100, rows: 30 });
      const { terminal } = launched.json() as { terminal: { id: string } };
      const question = await eventually(async () => (await call('ws_status')).data.questions?.[0] as { id: string } | undefined);
      expect((await page('DELETE', `/bob/garden/api/terminals/${terminal.id}`)).status).toBe(200);
      await eventually(async () => ((await call('ws_status')).data.agent.state === 'none' ? true : undefined));
      expect((await call('ws_status')).speech).toContain('Double jump too? The choices are Yes or No. No agent is working there right now, so your answer would wait until one starts.');
      expect((await call('ws_answer', { question: question.id, choice: 'Yes' })).speech).toMatch(/^I passed on your answer: Yes\. It waits in garden, but nobody is working there yet\./);
      expect((await call('ws_answer', { question: question.id, choice: 'Yes' })).data.state).toBe('duplicate');

      const { message } = (await call('ws_send', { text: 'Water the roses' })).data;
      expect((await call('ws_send', { text: 'water the roses' })).data).toMatchObject({ state: 'duplicate', message });
      const { workspaces } = k.h.gateway.deps;
      const { userId } = k.service().store.all()[0];
      await page('POST', '/_/api/workspace/stop', {});
      await eventually(async () => (workspaces.status(userId).status === 'stopped' ? true : undefined));
      await eventually(async () => ((await call('ws_open')).data.state === 'open' ? true : undefined));
      expect((await call('ws_status')).speech).toContain('so send it again.');
      expect((await call('ws_send', { text: 'Water the roses' })).data.state).toBe('queued');
    } finally {
      await k.close();
    }
  }, 180_000);

  it('the conversation refuses a site that would start a real agent', async () => {
    const said: string[] = [];
    const b = {
      open: async (url: string) => ({
        status: 200,
        headers: {},
        text: '<meta name="halugraph-terminal-token" content="t">',
        json: () => (url.endsWith('/me') ? { projects: [{ slug: 'space-jump' }], workspace: { status: 'stopped' } } : { agents: [{ id: 'claude', found: true, path: '/home/ada/.local/bin/claude' }] }),
      }),
      post: async (url: string) => (said.push(url), { status: 200, headers: {}, text: '', json: () => ({}) }),
    };
    const answers: Record<string, unknown[]> = {
      ws_projects: [{ speech: '', data: { workspace: 'asleep', projects: [{ name: 'space-jump' }] } }],
      ws_status: [{ speech: '', data: { open: false } }],
      ws_open: [{ speech: '', data: { state: 'open' } }],
      ws_send: [{ speech: '', data: {}, isError: true }, { speech: '', data: { agent: 'none', state: 'queued', offered_agents: ['x'] } }],
    };
    await expect(talk({ call: async (tool: string) => answers[tool].shift(), b, login: 'bob', out: () => {} })).rejects.toThrow('would start a real agent');
    expect(said).toEqual(['/_/api/workspace/stop']);
  });
});
