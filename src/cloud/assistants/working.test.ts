/** `ws_open`, `ws_send`, `ws_answer` through the real gateway, with a project server that says what a test needs (spec §13.19 Tools). */
import http from 'node:http';
import { WorkspaceUnavailable, type ProjectTarget } from '../contracts';
import { startAssistantsKit, type AssistantsKit } from './testAssistants';
import { callTool, fakeProject, quietBrief, type FakeProject } from './testProject';

const skip = process.platform !== 'linux'; // cloud mode is Linux-only (spec §13)

describe.skipIf(skip)('what an assistant sets in motion', () => {
  let k: AssistantsKit;
  let p: FakeProject;
  let token: string;
  let id: string;
  const call = (name: string, args: Record<string, unknown> = {}) => callTool(k, token, name, args);
  const end = () => k.service().endConnection(id, 'test');

  beforeEach(async () => {
    k = await startAssistantsKit();
    const bob = await k.h.signIn('bob');
    await k.projects('bob', ['garden', 'space-jump']);
    p = await fakeProject(k, ['garden', 'space-jump']);
    ({ access_token: token, id } = await k.connect(bob));
  }, 60_000);
  afterEach(async () => {
    vi.useRealTimers();
    await p?.close();
    await k?.close();
  }, 60_000);

  it('ws_send: asks for the brief, then sends like the window with the mark of the assistant; audited without the text', async () => {
    const r = await call('ws_send', { project: 'Space Jump', text: '  Make the jump higher ' });
    expect(r).toMatchObject({ isError: false, speech: 'Sent to the agent in space-jump. Ask me in a moment how it goes.', data: { project: 'space-jump', message: 'ev-m1', state: 'working', agent: 'waiting' } });
    expect(p.state.asked).toEqual(['GET /brief', 'POST /agent/message {"text":"Make the jump higher","view":"chat"}']);
    expect(p.state.headers[1]).toMatchObject({ 'x-halugraph-via': 'Claude', host: k.h.host });
    expect(p.state.headers[1]).not.toHaveProperty('x-halugraph-client');
    expect(p.activity).toHaveLength(1);
    expect((await k.audit('assistant-sent')).map((e) => [e.actor?.login, e.target, e.result, e.reason])).toEqual([['bob', 'space-jump', 'ok', `connection ${id} claude`]]);
    expect(JSON.stringify([await k.audit(), k.logs])).not.toMatch(/jump higher/);
  });

  it('ws_send: the same words again within two minutes are not sent, unless the user wants it', async () => {
    const send = (over = {}) => call('ws_send', { project: 'garden', text: 'Water it', ...over });
    // both at once: one goes out
    const two = await Promise.all([send(), send({ text: ' water  IT' })]);
    expect(two.map((r) => r.data.state).sort()).toEqual(['duplicate', 'working']);
    expect(await call('ws_send', { project: 'space-jump', text: 'Water it' })).toMatchObject({ data: { state: 'working' } });
    expect((await send({ again: true })).data.state).toBe('working');
    expect(p.posts()).toHaveLength(3);
    k.advance(2 * 60_000);
    expect((await send()).data.state).toBe('working');
  });

  it('ws_send starts nothing, and needs the whole name', async () => {
    p.open.delete('garden');
    const ensure = vi.spyOn(k.h.gateway.deps.workspaces, 'ensureProject');
    expect(await call('ws_send', { project: 'garden', text: 'x' })).toMatchObject({ isError: true, speech: 'garden is not open, so nothing was sent. Shall I open it?' });
    expect(await call('ws_send', { project: 'space', text: 'x' })).toMatchObject({ isError: true, speech: expect.stringContaining('whole name') });
    expect(await call('ws_send', { text: 'x' })).toMatchObject({ isError: true, speech: expect.stringContaining('Which project') });
    expect((await call('ws_send', { project: 'space-jump', text: 'ä'.repeat(4001) })).isError).toBe(true);
    expect((await call('ws_send', { project: 'space-jump', text: '   ' })).isError).toBe(true);
    expect([ensure.mock.calls, p.posts(), p.activity]).toEqual([[], [], []]);
    expect(await call('ws_send', { project: 'space-jump', text: 'ä'.repeat(4000) })).toMatchObject({ isError: false });
  });

  it('ws_send says who is there: nobody, an agent in its terminal, one without a sign, an open window', async () => {
    p.state.brief = quietBrief({ agent: { state: 'none', quietMinutes: 0 } });
    const none = await call('ws_send', { project: 'garden', text: '1' });
    expect(none.speech).toBe('Your message waits in garden, but nobody is working there yet. Start Claude Code, Codex or OpenCode on the project page.');
    expect(none.data).toMatchObject({ state: 'queued', offered_agents: ['Claude Code', 'Codex', 'OpenCode'] });
    p.state.answer = (_m, path, res) => path === '/terminals' && (res.writeHead(200, { 'content-type': 'application/json' }).end('{"terminals":[{"kind":"agent","running":true}]}'), true);
    expect((await call('ws_send', { project: 'garden', text: '2' })).speech).toContain('waiting for you in its terminal');
    p.state.brief = quietBrief({ agent: { state: 'quiet', name: 'Codex', quietMinutes: 7 }, pageOpen: true });
    expect((await call('ws_send', { project: 'garden', text: '3' })).speech).toBe('Sent to the agent in garden. It has shown no sign for 7 minutes, so it may be waiting for you in its terminal. What you have not saved in the open window yet is not part of it.');
  });

  it('an older workspace gets nothing at all', async () => {
    p.state.items['dlg-1'] = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Sure?', choices: ['Yes'], takesText: false, pageOnly: false };
    for (const old of [() => ((p.state.brief = quietBrief({ api: 1 })), undefined), () => (p.state.answer = (_m, path, res) => path === '/brief' && (res.writeHead(404).end(), true))]) {
      old();
      for (const [name, args] of [['ws_send', { text: 'x' }], ['ws_answer', { question: 'dlg-1', choice: 'Yes' }]] as const)
        expect(await call(name, { project: 'garden', ...args })).toMatchObject({ isError: true, speech: 'Restart your workspace once to use this. It still runs an older version.' });
    }
    expect(p.posts()).toEqual([]);
  });

  it('says so when the mark is missing, when the message was not taken, and when nobody knows', async () => {
    p.state.marks = false;
    expect((await call('ws_send', { project: 'garden', text: '1' })).speech).toContain('as if you had typed it yourself');
    expect(k.logs.some((l) => l.includes('without the mark'))).toBe(true);
    p.state.answer = (m, _path, res) => m === 'POST' && (res.writeHead(400, { 'content-type': 'application/json' }).end('{}'), true);
    expect(await call('ws_send', { project: 'garden', text: '2' })).toMatchObject({ isError: true, speech: 'garden did not take the message.' });
    p.state.answer = (m, _path, res) => m === 'POST' && (res.destroy(), true);
    expect(await call('ws_send', { project: 'garden', text: '3' })).toMatchObject({ isError: true, data: { state: 'unknown' }, speech: expect.stringContaining('cannot tell whether it arrived') });
    p.state.answer = undefined;
    // one that was refused may be tried again
    expect((await call('ws_send', { project: 'garden', text: '2' })).data.state).toBe('working');
    expect((await k.audit('assistant-sent')).map((e) => e.result)).toEqual(['ok', 'ok', 'failed', 'ok', 'failed', 'ok']);
  });

  describe('the same words after they went wrong', () => {
    const send = (text = 'Water it', over = {}) => call('ws_send', { project: 'garden', text, ...over });
    const mine = (id: string, state = 'working') => ({ id, state, via: { name: 'Claude' } });
    const breaks = () => (p.state.answer = (m, _path, res) => m === 'POST' && (res.destroy(), true));
    const wants = { data: { state: 'working' } };

    it('a message that was lost is sent again', async () => {
      await send();
      p.state.brief = quietBrief({ messages: [mine('ev-m1')] });
      expect((await send()).data).toMatchObject({ state: 'duplicate', message: 'ev-m1' });
      p.state.brief = quietBrief({ messages: [mine('ev-m1', 'lost')] });
      expect((await call('ws_status', { project: 'garden' })).speech).toContain('Send it again.');
      expect(await send()).toMatchObject(wants);
      // started anew: another run, which knows nothing
      p.state.brief = quietBrief({ cursor: 'ffffffff.1' });
      expect(await send()).toMatchObject(wants);
      expect(p.posts()).toHaveLength(3);
    });

    it('one that may not have arrived is looked for', async () => {
      p.state.brief = quietBrief({ messages: [mine('ev-old', 'done')] });
      breaks();
      expect((await send()).data.state).toBe('unknown');
      // it did not arrive
      p.state.answer = undefined;
      expect(await send()).toMatchObject(wants);
      breaks();
      expect((await send('Weed it')).data.state).toBe('unknown');
      p.state.answer = undefined;
      // it did: the one message nobody else sent
      p.state.brief = quietBrief({ messages: [mine('ev-old', 'done'), mine('ev-m1'), mine('ev-x')] });
      for (const speech of ['That did arrive in garden, so I did not send it again.', 'I sent that to garden just now, so I did not send it again.']) expect(await send('Weed it')).toMatchObject({ isError: false, speech, data: { state: 'duplicate', message: 'ev-x' } });
      expect(p.posts()).toHaveLength(3);
    });

    it('two that may not have arrived, and one that did: nobody can tell which', async () => {
      breaks();
      await send('a');
      await send('b');
      p.state.answer = undefined;
      p.state.brief = quietBrief({ messages: [mine('ev-x')] });
      expect(await send('a')).toMatchObject({ isError: true, data: { state: 'unknown' }, speech: 'I tried that just now, and I cannot tell whether it arrived. Shall I send it once more?' });
      expect(await send('a', { again: true })).toMatchObject(wants);
      expect(p.posts()).toHaveLength(3);
    });

    it('a repeat waits for the first call, and goes out itself when that one did not', async () => {
      let n = 0;
      p.state.answer = async (m, _path, res) => {
        if (m !== 'POST' || ++n > 1) return false;
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(400, { 'content-type': 'application/json' }).end('{}');
        return true;
      };
      const [a, b] = await Promise.all([send(), new Promise((r) => setTimeout(r, 80)).then(() => send())]);
      expect(a).toMatchObject({ isError: true, speech: 'garden did not take the message.' });
      expect(b).toMatchObject(wants);
    });

    it('the project closes right after it took the message: it was sent, and is lost', async () => {
      p.state.brief = quietBrief({ agent: { state: 'none' } });
      p.state.answer = (m) => (m === 'POST' && p.open.delete('garden'), false);
      expect(await send()).toMatchObject({ isError: false, data: { state: 'lost', message: 'ev-m1' }, speech: 'I sent that to garden, but the project was closed right after, so your message is lost. Shall I open it and send it again?' });
      p.state.answer = undefined;
      p.open.add('garden');
      expect((await send()).data.state).toBe('queued');
      expect((await k.audit('assistant-sent')).map((e) => e.result)).toEqual(['ok', 'ok']);
    });
  });

  it('ws_send: an agent with an open question says so', async () => {
    p.state.brief = quietBrief({ agent: { state: 'working', name: 'Codex' }, questions: [{ id: 'dlg-1', text: 'Sure?', choices: ['Yes'], pageOnly: false }] });
    expect((await call('ws_send', { project: 'garden', text: 'x' })).speech).toBe('Sent to the agent in garden. It has a question for you first.');
  });

  it('six messages and answers a minute, a hundred a day', async () => {
    const send = async (i: number) => (await call('ws_send', { project: 'garden', text: `n ${i}` })).speech;
    for (let i = 0; i < 6; i++) expect(await send(i)).toMatch(/^Sent/);
    expect(await send(6)).toBe('That was a lot in one minute. Nothing was sent. Wait a moment.');
    let sent = 6;
    let last = '';
    for (let i = 7; i < 300; i++) {
      k.advance(10_001);
      last = await send(i);
      if (!last.startsWith('Sent')) break;
      sent++;
    }
    expect(last).toContain('enough messages for one day');
    expect(sent).toBeGreaterThanOrEqual(100);
    expect(sent).toBeLessThanOrEqual(102);
    expect(p.posts()).toHaveLength(sent);
  }, 60_000);

  it('without an audit line nothing is sent, answered or opened', async () => {
    p.state.items['dlg-1'] = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Sure?', choices: ['Yes'], takesText: false, pageOnly: false };
    p.open.delete('space-jump');
    k.h.gateway.deps.audit.write = async () => {
      throw new Error('disk full');
    };
    for (const [name, args] of [['ws_send', { project: 'garden', text: 'x' }], ['ws_answer', { project: 'garden', question: 'dlg-1', choice: 'Yes' }]] as const) expect(await call(name, args)).toMatchObject({ isError: true, speech: 'It cannot be sent right now. Try again later.' });
    expect(p.posts()).toEqual([]);
    const { workspaces } = k.h.gateway.deps;
    workspaces.ensureProject = async (_u, _p, o) => (await o?.before?.('workspace'), Promise.reject(new Error('went on')));
    expect(await call('ws_open', { project: 'space-jump' })).toMatchObject({ isError: true, speech: 'It cannot be opened right now. Try again later.' });
    expect(k.logs.some((l) => l.includes('went on'))).toBe(false);
  });

  it.each(['ws_send', 'ws_answer'])('%s: access that ends right before the request leaves nothing behind', async (name) => {
    p.state.items['dlg-1'] = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Sure?', choices: ['Yes'], takesText: false, pageOnly: false };
    const args = name === 'ws_send' ? { project: 'garden', text: 'x' } : { project: 'garden', question: 'dlg-1', choice: 'Yes' };
    const { audit } = k.h.gateway.deps;
    const write = audit.write.bind(audit);
    audit.write = async (e) => {
      await write(e);
      if ((e.event === 'assistant-sent' || e.event === 'assistant-answered') && e.result === 'ok') await end();
    };
    expect((await call(name, args)).status).toBe(401);
    expect(p.posts()).toEqual([]);
    expect((await k.audit(name === 'ws_send' ? 'assistant-sent' : 'assistant-answered')).map((e) => e.result)).toEqual(['ok', 'failed']);
  });

  it('a block in the ACL, a changed password and a lost scope stop it at the same place', async () => {
    const { audit, acl } = k.h.gateway.deps;
    const write = audit.write.bind(audit);
    let strike = () => {};
    audit.write = async (e) => {
      await write(e);
      if (e.event === 'assistant-sent' && e.result === 'ok') strike();
    };
    const c = k.service().store.get(id)!;
    strike = () => void (c.consent = { 'projects:read': 1 });
    expect(await call('ws_send', { project: 'garden', text: 'a' })).toMatchObject({ status: 200, isError: true, speech: 'This connection has ended. Nothing was done.' });
    c.consent = { 'projects:read': 1, 'projects:work': 1 };
    strike = () => void (acl.decide = () => ({ allowed: false }) as never);
    expect((await call('ws_send', { project: 'garden', text: 'b' })).status).toBe(401);
    expect(p.posts()).toEqual([]);
  });

  it('ws_answer: the exact choice, in the words the assistant was given; the original goes to the project', async () => {
    const q = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Double jump **too**?', choices: ['**Yes**', 'No', 'See https://x.example'], takesText: false, pageOnly: false };
    p.state.items['dlg-1'] = q;
    const answer = (over: Record<string, unknown>) => call('ws_answer', { project: 'garden', question: 'dlg-1', choice: 'Yes', ...over });
    for (const choice of ['yes', 'Y', 'Maybe']) expect(await answer({ choice })).toMatchObject({ isError: true, speech: 'That is not one of the choices. They are Yes, No or See a link.', data: { choices: ['Yes', 'No', 'See (link)'] } });
    expect(await answer({ text: 'but slowly' })).toMatchObject({ isError: true });
    expect(p.posts()).toEqual([]);
    expect(await answer({})).toMatchObject({ isError: false, speech: 'I passed on your answer: Yes.', data: { state: 'answered', choice: 'Yes' } });
    expect(p.posts()).toEqual(['POST /dialogs/dlg-1/answer {"action":"**Yes**"}']);
    p.state.items['dlg-1'] = { ...q, takesText: true };
    await answer({ choice: 'See (link)', text: ' in green ' });
    expect(p.posts()[1]).toBe('POST /dialogs/dlg-1/answer {"action":"See https://x.example","text":"in green"}');
    expect((await k.audit('assistant-answered')).map((e) => [e.target, e.result])).toEqual([['garden', 'ok'], ['garden', 'ok']]);
    expect(p.activity).toHaveLength(2);
  });

  it('ws_answer: once more is no failure, another choice is', async () => {
    const q = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Sure?', choices: ['Yes', 'No'], takesText: false, pageOnly: false };
    p.state.items['dlg-1'] = q;
    p.state.answer = async (m) => {
      if (m === 'POST') await new Promise((r) => setTimeout(r, 200));
      if (m === 'POST') p.state.items['dlg-1'] = { ...q, state: 'answered' };
      return false;
    };
    const answer = (choice = 'Yes') => call('ws_answer', { project: 'garden', question: 'dlg-1', choice });
    const [a, b] = await Promise.all([answer(), new Promise((r) => setTimeout(r, 80)).then(() => answer())]);
    expect(a.speech).toBe('I passed on your answer: Yes.');
    expect(b).toMatchObject({ isError: false, speech: 'I passed on your answer already: Yes.', data: { state: 'duplicate', choice: 'Yes' } });
    expect(await answer('No')).toMatchObject({ isError: true, speech: 'I passed on another answer already: Yes. It cannot be changed any more.' });
    expect(await call('ws_answer', { project: 'garden', question: 'dlg-1', choice: 'Yes', text: 'but slowly' })).toMatchObject({ isError: true, data: { state: 'closed' } });
    k.advance(2 * 60_000);
    expect(await answer()).toMatchObject({ isError: true, speech: 'That question was answered or closed already.' });
    expect(p.posts()).toHaveLength(1);
  });

  it('ws_answer: says when nobody is there to take it', async () => {
    const q = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Sure?', choices: ['Yes'], takesText: false, pageOnly: false };
    p.state.items['dlg-1'] = q;
    p.state.brief = quietBrief({ agent: { state: 'none' }, questions: [q] });
    expect(await call('ws_answer', { project: 'garden', question: 'dlg-1', choice: 'Yes' })).toMatchObject({
      isError: false,
      speech: 'I passed on your answer: Yes. It waits in garden, but nobody is working there yet. Start Claude Code, Codex or OpenCode on the project page.',
      data: { state: 'answered', agent: 'none', offered_agents: ['Claude Code', 'Codex', 'OpenCode'] },
    });
  });

  it('ws_answer: the window only, closed, unknown, two choices that look the same', async () => {
    const q = { kind: 'question', id: 'dlg-1', state: 'open', text: 'Delete it?', choices: ['Yes', 'No'], takesText: false, pageOnly: true };
    const answer = () => call('ws_answer', { project: 'garden', question: 'dlg-1', choice: 'Yes' });
    expect((await answer()).speech).toBe('I do not know that question. Ask for the status again.');
    p.state.items['dlg-1'] = q;
    expect((await answer()).speech).toBe('Please answer this one in the project window.');
    // a server that does not say so is taken for one that means the window
    p.state.items['dlg-1'] = { ...q, pageOnly: undefined };
    expect((await answer()).data.state).toBe('page-only');
    p.state.items['dlg-1'] = { ...q, pageOnly: false, choices: ['Yes', '_Yes_'] };
    expect((await answer()).data.state).toBe('page-only');
    p.state.items['dlg-1'] = { ...q, pageOnly: false, state: 'answered' };
    expect((await answer()).data.state).toBe('closed');
    expect(p.posts()).toEqual([]);
    // the project server has the last word
    p.state.items['dlg-1'] = { ...q, pageOnly: false };
    for (const [status, body, state] of [[409, '{}', 'closed'], [403, '{"code":"page-only"}', 'page-only'], [400, '{}', 'refused']] as const) {
      p.state.answer = (m, _path, res) => m === 'POST' && (res.writeHead(status, { 'content-type': 'application/json' }).end(body), true);
      expect((await answer()).data.state).toBe(state);
    }
    expect(p.activity).toEqual([]);
  });

  describe('ws_open', () => {
    const target = {} as ProjectTarget;
    const started: string[] = [];
    /** A manager that starts as told. */
    const manager = (steps: (() => Promise<ProjectTarget> | ProjectTarget)[]) => {
      started.length = 0;
      let i = 0;
      k.h.gateway.deps.workspaces.ensureProject = async (_u, project, o) => {
        expect(o?.evict).toBe(false);
        const step = steps[Math.min(i++, steps.length - 1)];
        if (i <= 2) {
          await o!.before!(i === 1 ? 'workspace' : 'project');
          started.push(i === 1 ? 'workspace' : project.slug);
        }
        return step();
      };
    };
    const starting = () => Promise.reject(new WorkspaceUnavailable('starting', 'x', 2));
    beforeEach(() => p.open.clear());

    it('starts the workspace, then the project; counted and audited once; two calls share it', async () => {
      manager([starting, () => (p.open.add('garden'), target)]);
      p.state.brief = quietBrief({ agent: { state: 'none' } });
      const [a, b] = await Promise.all([call('ws_open', { project: 'garden' }), call('ws_open', { project: 'Garden' })]);
      expect(a.speech).toBe('garden is open. No agent is working there yet. Start Claude Code, Codex or OpenCode on the project page.');
      expect(b.data.state).toBe('open');
      expect(started).toEqual(['workspace', 'garden']);
      expect((await k.audit('assistant-opened')).map((e) => [e.target, e.result])).toEqual([['garden', 'ok']]);
      expect(p.activity).toHaveLength(1);
    });

    it('pushes nothing out: it names what runs', async () => {
      manager([() => Promise.reject(new WorkspaceUnavailable('too-many-projects', '<b>raw</b>', undefined, ['a', 'b', 'c']))]);
      expect(await call('ws_open', { project: 'garden' })).toMatchObject({ isError: true, speech: '3 projects are running, and no more fit: a, b and c. Stop one on your projects page first.', data: { running: ['a', 'b', 'c'] } });
      expect((await call('ws_status', { project: 'garden' })).speech).toBe('When I tried a moment ago, garden could not be opened. 3 projects were running, and there was no room for another: a, b and c. Shall I try again?');
      // it ran since: over
      p.open.add('garden');
      await call('ws_status', { project: 'garden' });
      p.open.delete('garden');
      expect((await call('ws_status', { project: 'garden' })).speech).not.toContain('could not be opened');
    });

    it('a workspace that fails, or that the user stops, is not started again and again', async () => {
      const w = k.h.gateway.deps.workspaces;
      w.ensureProject = async (_u, _p, o) => {
        await o!.before!('workspace');
        started.push('workspace');
        return starting();
      };
      started.length = 0;
      expect((await call('ws_open', { project: 'garden' })).speech).toContain('did not start, or it was stopped again');
      expect(started).toEqual(['workspace']);
      expect((await k.audit('assistant-opened')).map((e) => e.result)).toEqual(['ok', 'failed']);
    });

    it.each(['workspace', 'project'])('access that ends right before the %s starts: it does not', async (what) => {
      manager([starting, () => target]);
      const take = k.h.gateway.deps.workspaces.ensureProject;
      k.h.gateway.deps.workspaces.ensureProject = (u, x, o) => take(u, x, { ...o, before: async (w) => (w === what && (await end()), o!.before!(w)) });
      expect((await call('ws_open', { project: 'garden' })).status).toBe(401);
      await vi.waitFor(async () => expect(started).toEqual(what === 'workspace' ? [] : ['workspace']));
      await new Promise((r) => setTimeout(r, 700));
      expect(started).toEqual(what === 'workspace' ? [] : ['workspace']);
    });

    it('a site that is busy for a moment is asked again, one that stays busy is not', async () => {
      const w = k.h.gateway.deps.workspaces;
      let tries = 0;
      const busy = () => new WorkspaceUnavailable('busy', 'x', 5);
      w.ensureProject = async (_u, _p, o) => {
        await o!.before!('workspace');
        if (++tries < 3) throw busy();
        return target;
      };
      expect((await call('ws_open', { project: 'garden' })).data.state).toBe('open');
      expect(tries).toBe(3);
      w.ensureProject = async (_u, _p, o) => {
        await o!.before!('workspace');
        k.advance(25_000);
        throw busy();
      };
      expect((await call('ws_open', { project: 'garden' })).speech).toMatch(/^The site is busy/);
      expect((await k.audit('assistant-opened')).map((e) => e.result)).toEqual(['ok', 'ok', 'failed']);
    });

    it('an opening two assistants share outlives the connection that began it', async () => {
      const other = await k.connect(await k.h.signIn('bob'));
      let ready = false;
      let begun = 0;
      k.h.gateway.deps.workspaces.ensureProject = async (_u, _p, o) => {
        await o!.before!('project');
        begun++;
        if (!ready) return starting();
        p.open.add('garden');
        return target;
      };
      const a = call('ws_open', { project: 'garden' });
      await vi.waitFor(() => expect(begun).toBeGreaterThan(0));
      const b = callTool(k, other.access_token, 'ws_open', { project: 'garden' });
      await new Promise((r) => setTimeout(r, 200));
      await end();
      ready = true;
      expect((await a).status).toBe(401);
      expect((await b).data.state).toBe('open');
      p.open.delete('garden');
      expect((await callTool(k, other.access_token, 'ws_status', { project: 'garden' })).speech).not.toContain('not connected');
    });

    it('one that starts nothing is no activity: it could keep the workspace awake for ever', async () => {
      p.open.add('garden');
      k.h.gateway.deps.workspaces.ensureProject = async () => target;
      for (let i = 0; i < 3; i++) expect((await call('ws_open', { project: 'garden' })).speech).toBe('garden is open already.');
      expect(p.activity).toEqual([]);
      expect(await k.audit('assistant-opened')).toEqual([]);
    });

    it('says that an older workspace has to be restarted', async () => {
      p.open.add('garden');
      k.h.gateway.deps.workspaces.ensureProject = async () => target;
      p.state.answer = (_m, _path, res) => (res.writeHead(404).end(), true);
      expect((await call('ws_open', { project: 'garden' })).speech).toBe('garden is open already. Restart your workspace once to use this. It still runs an older version.');
    });

    it('ten a day', async () => {
      const { workspaces } = k.h.gateway.deps;
      workspaces.ensureProject = async (_u, _p, o) => (await o!.before!('project'), target);
      for (let i = 0; i < 10; i++) expect((await call('ws_open', { project: 'garden' })).isError).toBe(false);
      expect((await call('ws_open', { project: 'garden' })).speech).toContain('enough projects opened for one day');
      // one that runs costs nothing
      workspaces.ensureProject = async () => target;
      expect((await call('ws_open', { project: 'garden' })).isError).toBe(false);
    });
  });

  it('a connection that may only read has no tool that works', async () => {
    const bob = await k.h.signIn('bob');
    const t = await k.connect(bob, { scopes: ['projects:read'] });
    for (const [name, args] of [['ws_open', { project: 'garden' }], ['ws_send', { project: 'garden', text: 'x' }], ['ws_answer', { project: 'garden', question: 'q', choice: 'y' }]] as const) expect((await callTool(k, t.access_token, name, args)).status).toBe(403);
    expect((await callTool(k, t.access_token, 'ws_status', { project: 'garden' })).isError).toBe(false);
  });

  it("another user's project does not exist", async () => {
    await k.h.signIn('alice');
    await k.projects('alice', ['secret-plan']);
    for (const [name, args] of [['ws_open', {}], ['ws_send', { text: 'x' }], ['ws_status', {}], ['ws_read', { item: 'n-1' }], ['ws_answer', { question: 'q', choice: 'y' }]] as const) {
      const r = await call(name, { project: 'secret-plan', ...args });
      expect(r).toMatchObject({ isError: true, speech: expect.stringContaining('no project with that name') });
      expect(JSON.stringify(r)).not.toContain('secret-plan');
    }
    expect(p.state.asked).toEqual([]);
  });

  it('an assistant that hangs up before the message went out sends nothing', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const arrived = new Promise<void>((r) => (asked = r));
    const { audit } = k.h.gateway.deps;
    const write = audit.write.bind(audit);
    audit.write = async (e) => {
      if (e.event === 'assistant-sent' && e.result === 'ok') (asked(), await held);
      await write(e);
    };
    const req = http.request({ host: '127.0.0.1', port: k.h.port, method: 'POST', path: '/_/mcp', headers: { host: k.h.host, 'content-type': 'application/json', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-11-25' } });
    req.on('error', () => {});
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ws_send', arguments: { project: 'garden', text: 'x' } } }));
    await arrived;
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    release();
    await new Promise((r) => setTimeout(r, 300));
    expect(p.posts()).toEqual([]);
  });
});
