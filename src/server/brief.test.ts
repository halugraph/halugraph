/**
 * The brief (spec §13.19) over the real bridge: message states, what belongs to which message, news and its cursor, the
 * agent's state and the size. The routes are in http.test.ts.
 */
import { BRIEF_LIMITS, type BriefResponse } from '../shared/api';
import type { CompileRecord, MessageEvent } from '../shared/types';
import { AgentBridge, MAX_SENT } from './bridge';
import { QUIET_MS, createBrief } from './brief';
import { StoreError } from './paths';

const bridges: AgentBridge[] = [];
afterEach(() => {
  for (const b of bridges.splice(0)) b.dispose();
  vi.useRealTimers();
});

function setup() {
  const bridge = new AgentBridge();
  bridges.push(bridge);
  const records: CompileRecord[] = [];
  const facts = { project: 'space jump', problems: 0, unsaved: false, pageOpen: false };
  const deps = { bridge, compiles: { list: () => records }, facts: async () => facts };
  const brief = createBrief(deps);
  const via = { name: 'Claude' };
  return {
    bridge,
    records,
    brief,
    again: () => createBrief(deps),
    send: (text: string, fromPage = false) => (bridge.enqueue({ type: 'message', text, instructions: 'x', ...(fromPage ? {} : { via }) }) as MessageEvent).id,
    /** The agent's next event. */
    take: async (consumer?: string) => (await bridge.wait(0, { consumer }).promise).id,
    compile(id: string, state: CompileRecord['state'], more: Partial<CompileRecord> = {}) {
      const i = records.findIndex((r) => r.id === id);
      const record = { ...(records[i] ?? { id, graph: 'main', requestedAt: '2026-12-29T10:00:00.000Z' }), state, ...more };
      if (i < 0) records.unshift(record);
      else records[i] = record;
    },
    async states() {
      return Object.fromEntries((await brief.read({})).messages.map((m) => [m.id, m.state]));
    },
  };
}

const ask = (b: AgentBridge, markdown: string, consumer?: string) => b.createDialog({ title: 'Question from the agent', markdown, actions: ['Yes', 'No'] }, 'agent', { consumer });

describe('the state of a message', () => {
  it('queued, working, done; reading takes nothing and is no agent', async () => {
    const t = setup();
    const id = t.send('higher');
    expect(await t.states()).toEqual({ [id]: 'queued' });
    const first = await t.brief.read({});
    expect(first).toMatchObject({ api: 2, project: 'space jump', agent: { state: 'none' }, messages: [{ via: { name: 'Claude' } }], build: null });
    expect(t.bridge.pendingEvents).toBe(1);
    expect(await t.take()).toBe(id);
    expect(await t.states()).toEqual({ [id]: 'working' });
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  it('needs-you while a question is open, also after the call stopped waiting; its late answer reopens it', async () => {
    const t = setup();
    const id = t.send('higher');
    await t.take();
    const d = ask(t.bridge, 'Double jump too?');
    expect(d.messageId).toBe(id);
    expect(await t.states()).toEqual({ [id]: 'needs-you' });
    await t.take(); // back in the loop
    expect(await t.states()).toEqual({ [id]: 'needs-you' });
    t.bridge.answerDialog(d.id, 'Yes');
    expect(await t.states()).toEqual({ [id]: 'working' }); // the answer waits for the agent
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'working' });
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  it('a message the agent only wants read is a reply, not a question', async () => {
    const t = setup();
    const id = t.send('explain');
    await t.take();
    const said = t.bridge.createDialog({ title: 'Plan', markdown: 'First **this**.' });
    await t.take();
    expect(await t.brief.read({})).toMatchObject({ messages: [{ id, state: 'done' }], questions: [], replies: [{ id: said.id, to: id, title: 'Plan', text: 'First **this**.', cut: false }] });
  });

  it('working until the build it asked for ended', async () => {
    const t = setup();
    const id = t.send('and build it');
    await t.take();
    t.bridge.reserveTurnRequest(id)!('20261229-100000');
    t.compile('20261229-100000', 'queued');
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'working' });
    t.bridge.enqueue({ type: 'compile', compileId: '20261229-100000', graph: 'main', instructions: 'x' } as Parameters<AgentBridge['enqueue']>[0]);
    await t.take();
    t.compile('20261229-100000', 'running', { progress: { text: 'Bundling', value: 0.5 } });
    expect((await t.brief.read({})).build).toMatchObject({ id: '20261229-100000', to: id, state: 'running', progress: 0.5, note: 'Bundling' });
    t.compile('20261229-100000', 'succeeded', { summary: 'Higher.', finishedAt: '2026-12-29T10:05:00.000Z' });
    t.bridge.compileEnded('20261229-100000');
    const done = await t.brief.read({});
    // the build ended, and the agent has yet to reply
    expect(done.messages).toMatchObject([{ id, state: 'working' }]);
    expect(t.bridge.notify({ message: 'It is higher' }).messageId).toBe(id);
    expect(done.build).toMatchObject({ state: 'succeeded', note: 'Higher.', finishedAt: '2026-12-29T10:05:00.000Z' });
    expect(done.build).not.toHaveProperty('progress');
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  it('a build taken up without its event holds its message too; a tool used beside the loop does not', async () => {
    const t = setup();
    const id = t.send('build it');
    await t.take();
    t.bridge.reserveTurnRequest(id)!('A');
    await t.take();
    t.bridge.setAgentCompile('A', 'mcp:1'); // it never waits
    expect(await t.states()).toEqual({ [id]: 'done' });
    t.bridge.setAgentCompile('A');
    expect(await t.states()).toEqual({ [id]: 'working' });
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  it('lost when the agent was started anew during its build', async () => {
    const t = setup();
    const id = t.send('build it');
    await t.take();
    t.bridge.reserveTurnRequest(id)!('A');
    await t.take();
    t.bridge.enqueue({ type: 'compile', compileId: 'A', graph: 'main', instructions: 'x' } as Parameters<AgentBridge['enqueue']>[0]);
    await t.take();
    t.bridge.hello('Claude Code');
    expect(await t.states()).toEqual({ [id]: 'lost' });
  });

  it('working while a background task of it is open', async () => {
    const t = setup();
    const id = t.send('research');
    await t.take();
    const task = t.bridge.startTask({ title: 'Research' });
    expect(task.messageId).toBe(id);
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'working' });
    t.bridge.updateTask(task.id, { text: 'found', state: 'done' });
    expect(await t.states()).toEqual({ [id]: 'working' }); // its event waits
    await t.take();
    await t.take();
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  it('lost when the agent was started anew in between; a message that was done stays done', async () => {
    const t = setup();
    const done = t.send('one');
    await t.take();
    await t.take();
    const lost = t.send('two');
    await t.take();
    t.bridge.hello('Claude Code');
    expect(await t.states()).toEqual({ [done]: 'done', [lost]: 'lost' });
    expect(t.bridge.notify({ message: 'Hello again' })).not.toHaveProperty('messageId');
  });

  it('an MCP agent whose connection dropped goes on over a new one', async () => {
    const t = setup();
    const id = t.send('one');
    await t.take('mcp:1');
    t.bridge.forgetConsumer('mcp:1');
    expect(await t.states()).toEqual({ [id]: 'working' });
    await t.take('mcp:2');
    expect(await t.states()).toEqual({ [id]: 'done' });
  });

  describe('with another agent there', () => {
    it('whose next wait does not finish what a closed session left; it is lost when nobody comes', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t = setup();
      t.bridge.hello('Two', 'mcp', 'mcp:2');
      const id = t.send('one');
      await t.take('mcp:1');
      t.bridge.forgetConsumer('mcp:1');
      await t.take('mcp:2');
      t.bridge.hello('Two', 'mcp', 'mcp:2');
      expect(await t.states()).toEqual({ [id]: 'working' });
      vi.setSystemTime(Date.now() + 91_000);
      expect(await t.states()).toEqual({ [id]: 'lost' });
      await t.take('mcp:3');
      expect(await t.states()).toEqual({ [id]: 'lost' });
    });

    it('the new session of the first one finishes it, however long it works', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t = setup();
      await t.take('mcp:2');
      const id = t.send('one');
      await t.take('mcp:1');
      t.bridge.forgetConsumer('mcp:1');
      t.bridge.noteConsumer('mcp:3'); // its relay connected again
      expect(t.bridge.notify({ message: 'x' }, { consumer: 'mcp:3' }).messageId).toBe(id);
      vi.setSystemTime(Date.now() + 600_000);
      await t.take('mcp:2');
      expect(await t.states()).toEqual({ [id]: 'working' });
      await t.take('mcp:3');
      expect(await t.states()).toEqual({ [id]: 'done' });
    });

    it('that got the answer to a question of the first one: done when both are', async () => {
      const t = setup();
      const id = t.send('one');
      await t.take('mcp:1');
      const d = ask(t.bridge, 'Which?', 'mcp:1');
      t.bridge.answerDialog(d.id, 'Yes');
      await t.take('mcp:2');
      await t.take('mcp:2');
      expect(t.bridge.turn('mcp:1')?.messageId).toBe(id);
      expect(await t.states()).toEqual({ [id]: 'working' });
      await t.take('mcp:1');
      expect(await t.states()).toEqual({ [id]: 'done' });
    });

    it('an answer that never reached it leaves the first one at work', async () => {
      const t = setup();
      const id = t.send('one');
      await t.take('mcp:1');
      const d = ask(t.bridge, 'Which?', 'mcp:1');
      t.bridge.answerDialog(d.id, 'Yes');
      t.bridge.requeue(await t.bridge.wait(0, { consumer: 'mcp:2' }).promise, { drop: true });
      expect(await t.states()).toEqual({ [id]: 'working' });
    });
  });

  describe('of a command-line agent that is gone', () => {
    it('lost when another agent said hello and it stays silent; a sign of it takes it back', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t = setup();
      const id = t.send('one');
      await t.take();
      vi.setSystemTime(Date.now() + 600_000);
      expect(await t.states()).toEqual({ [id]: 'working' }); // silent alone says nothing
      t.bridge.touch({ consumer: 'cli' });
      t.bridge.hello('New', 'mcp', 'mcp:1');
      const waiter = t.bridge.wait(60_000, { consumer: 'mcp:1', transport: 'mcp' });
      expect(await t.states()).toEqual({ [id]: 'working' });
      vi.setSystemTime(Date.now() + 91_000);
      expect(await t.states()).toEqual({ [id]: 'lost' });
      t.bridge.touch({ consumer: 'cli' });
      expect(await t.states()).toEqual({ [id]: 'working' });
      waiter.cancel();
      await t.take();
      expect(await t.states()).toEqual({ [id]: 'done' });
    });

    it('lost with its terminal, also when the next one never says hello; not when it outlived it', async () => {
      const t = setup();
      const id = t.send('one');
      await t.bridge.wait(0, { terminal: 't1' }).promise;
      t.bridge.terminalEnded('t1');
      expect(await t.states()).toEqual({ [id]: 'lost' });
      t.bridge.touch({ consumer: 'cli' });
      expect(await t.states()).toEqual({ [id]: 'working' });
      t.bridge.terminalEnded('t1');
      t.bridge.touch({ consumer: 'cli', terminal: 't2' });
      await t.bridge.wait(0, { terminal: 't2' }).promise;
      expect(await t.states()).toEqual({ [id]: 'lost' });
    });
  });

  it('an event that never reached the agent is queued again', async () => {
    const t = setup();
    const id = t.send('one');
    const event = await t.bridge.wait(0).promise;
    t.bridge.requeue(event);
    expect(await t.states()).toEqual({ [id]: 'queued' });
  });

  it('lists the newest five, those of an assistant first; old ones are forgotten', async () => {
    const t = setup();
    const mine = [t.send('a'), t.send('b')];
    const page = Array.from({ length: 6 }, (_, i) => t.send(`p${i}`, true));
    expect((await t.brief.read({})).messages.map((m) => m.id)).toEqual([...mine, ...page.slice(-3)]);
    for (let i = 0; i < MAX_SENT; i++) t.send(`${i}`);
    expect(t.bridge.briefSource(() => false).messages).toHaveLength(MAX_SENT);
  });
});

describe('what belongs to which message', () => {
  it('a notification: the turn; a build: its message; a build the user started: none', async () => {
    const t = setup();
    const id = t.send('build it');
    await t.take();
    expect(t.bridge.notify({ message: 'On it' }).messageId).toBe(id);
    expect(t.bridge.notify({ message: 'Agent ready' })).not.toHaveProperty('messageId');
    expect(t.bridge.notify({ message: 'Compiled', source: 'server' })).not.toHaveProperty('messageId');
    t.bridge.reserveTurnRequest(id)!('A');
    t.bridge.wait(0);
    t.bridge.setAgentCompile('A');
    t.bridge.compileEnded('A');
    expect(t.bridge.notify({ message: 'It is higher' }).messageId).toBe(id);
    t.bridge.setAgentCompile('B');
    expect(t.bridge.notify({ message: 'Built' })).not.toHaveProperty('messageId');
    t.bridge.wait(0);
    expect(t.bridge.notify({ message: 'By the way' }).messageId).toBe(id); // the last message, as for graph changes
  });

  it('two agents at once: each its own', async () => {
    const t = setup();
    const [a, b] = [t.send('a'), t.send('b')];
    await t.take('mcp:1');
    await t.take('mcp:2');
    expect(t.bridge.notify({ message: 'x' }, { consumer: 'mcp:1' }).messageId).toBe(a);
    expect(ask(t.bridge, 'x', 'mcp:2').messageId).toBe(b);
    await t.take('mcp:1');
    expect(t.bridge.notify({ message: 'later' }, { consumer: 'mcp:1' }).messageId).toBe(a);
  });

  it('an agent that took none is not given what another one has; tools used beside the loop are', async () => {
    const t = setup();
    const a = t.send('a');
    await t.take('mcp:1');
    expect(t.bridge.notify({ message: 'x' }, { consumer: 'cli' }).messageId).toBe(a);
    await t.take('mcp:2');
    expect(ask(t.bridge, 'which?', 'mcp:2')).not.toHaveProperty('messageId');
    expect(await t.states()).toEqual({ [a]: 'working' });
  });
});

describe('news', () => {
  it('with a cursor: only replies after it; questions and states always', async () => {
    const t = setup();
    const id = t.send('higher');
    await t.take();
    t.bridge.notify({ message: 'one' });
    const first = await t.brief.read({});
    expect(first).toMatchObject({ changed: true, replies: [{ text: 'one' }] });
    const none = await t.brief.read({ since: first.cursor });
    expect(none).toMatchObject({ changed: false, replies: [], cursor: first.cursor, messages: [{ id, state: 'working' }] });
    const q = ask(t.bridge, 'Two?');
    t.bridge.notify({ message: 'two' });
    // another reader looks in between and takes nothing away
    await t.brief.read({});
    const next = await t.brief.read({ since: first.cursor });
    expect(next).toMatchObject({ changed: true, replies: [{ text: 'two' }], questions: [{ id: q.id }] });
    expect((await t.brief.read({ since: next.cursor })).questions).toHaveLength(1);
  });

  it('a look of another reader during the answer never moves the cursor past what the answer shows', async () => {
    const t = setup();
    const other = { read: () => t.brief.read({}) };
    const { cursor } = await t.brief.read({});
    const answers: BriefResponse[] = [];
    const reading = t.brief.read({ since: cursor }).then((a) => answers.push(a));
    t.bridge.notify({ message: 'just now' });
    await Promise.all([reading, other.read()]);
    const later = await t.brief.read({ since: answers[0].cursor });
    expect([...answers[0].replies, ...later.replies].map((r) => r.text)).toEqual(['just now']);
  });

  it.each(['nonsense', 'deadbeef.3'])('the cursor %j of another run: everything is new', async (since) => {
    const t = setup();
    t.bridge.notify({ message: 'one' });
    const started = Date.now();
    expect(await t.brief.read({ since, waitMs: 5000 })).toMatchObject({ reset: true, changed: true, replies: [{ text: 'one' }] });
    expect(Date.now() - started).toBeLessThan(2000);
    const old = (await t.brief.read({})).cursor;
    expect(await t.again().read({ since: old })).toMatchObject({ reset: true });
  });

  it('waits for news, at most as long as asked; progress and another wait are none', async () => {
    const t = setup();
    t.compile('A', 'running');
    const { cursor } = await t.brief.read({});
    const nothing = t.brief.read({ since: cursor, waitMs: 700 });
    t.compile('A', 'running', { progress: { text: 'Still bundling' } });
    expect(await nothing).toMatchObject({ changed: false, build: { note: 'Still bundling' } });
    const some = t.brief.read({ since: cursor, waitMs: 15_000 });
    setTimeout(() => t.bridge.notify({ message: 'now' }), 50);
    const started = Date.now();
    expect(await some).toMatchObject({ changed: true, replies: [{ text: 'now' }] });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('a lost connection and a stop end the wait', async () => {
    const t = setup();
    const { cursor } = await t.brief.read({});
    let alive = true;
    const gone = t.brief.read({ since: cursor, waitMs: 15_000, alive: () => alive });
    const stopped = t.brief.read({ since: cursor, waitMs: 15_000 });
    const started = Date.now();
    alive = false;
    await gone;
    t.bridge.shutdown();
    await stopped;
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('the build', () => {
  it('the one that runs, else the queued one that is next, else the newest', async () => {
    const t = setup();
    const build = async () => (await t.brief.read({})).build?.id;
    for (const id of ['A', 'B', 'C']) t.compile(id, 'queued');
    expect(await build()).toBe('A');
    t.compile('B', 'running');
    expect(await build()).toBe('B');
    for (const id of ['A', 'B', 'C']) t.compile(id, 'succeeded');
    expect(await build()).toBe('C');
  });
});

describe('the agent', () => {
  it('waiting, working, quiet after five minutes, none', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = setup();
    const agent = async () => (await t.brief.read({})).agent;
    t.bridge.hello('Claude Code');
    t.send('x');
    await t.take();
    expect(await agent()).toEqual({ state: 'working', name: 'Claude Code', quietMinutes: 0 });
    vi.setSystemTime(Date.now() + QUIET_MS + 61_000);
    expect(await agent()).toMatchObject({ state: 'quiet', quietMinutes: 6 });
    const waiter = t.bridge.wait(60_000);
    expect(await agent()).toMatchObject({ state: 'waiting' });
    waiter.cancel();
    vi.setSystemTime(Date.now() + 120_000);
    expect(await agent()).toMatchObject({ state: 'none' });
  });

  it('a call that waits for the user is not quiet', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = setup();
    t.send('x');
    await t.take();
    const waiter = t.bridge.waitDialog(ask(t.bridge, 'Really?').id, 60_000, { consumer: 'cli' });
    vi.setSystemTime(Date.now() + 2 * QUIET_MS);
    expect((await t.brief.read({})).agent).toMatchObject({ state: 'working' });
    waiter.cancel();
  });

  it('gone with its terminal', async () => {
    const t = setup();
    t.send('x');
    await t.take();
    t.bridge.touch({ consumer: 'cli', terminal: 't1' });
    t.bridge.terminalEnded('t1');
    expect((await t.brief.read({})).agent.state).toBe('none');
    t.bridge.touch({ consumer: 'cli', terminal: 't1' });
    expect((await t.brief.read({})).agent.state).toBe('working');
  });
});

describe('size and texts', () => {
  it('stays under its limit whatever the agent writes', async () => {
    const t = setup();
    const huge = '👍"\\\u0007\ud800\u2028'.repeat(20_000);
    for (let i = 0; i < 30; i++) {
      t.send(huge);
      await t.take();
      t.bridge.notify({ title: huge, message: huge });
      t.bridge.createDialog({ title: huge, markdown: huge });
      t.bridge.createDialog({ title: huge, markdown: huge, actions: Array.from({ length: 40 }, (_, k) => '👍'.repeat(60) + k), input: {} });
    }
    t.bridge.hello(huge);
    t.compile('A', 'failed', { summary: huge, graph: huge });
    const answer = await t.brief.read({});
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(BRIEF_LIMITS.bytes);
    expect(answer).toMatchObject({ moreReplies: 55, moreQuestions: 25 });
    expect([answer.replies.length, answer.questions.length, answer.messages.length]).toEqual([5, 5, 5]);
    expect(JSON.stringify(answer)).not.toContain('\\u0007');
    const { item } = t.brief.item(answer.replies[0].id);
    expect(item.cut).toBe(true);
    expect([...item.text].length).toBe(BRIEF_LIMITS.itemText);
  });

  it('cuts at a character and says so; the item has more', async () => {
    const t = setup();
    const n = t.bridge.notify({ message: '👍'.repeat(BRIEF_LIMITS.text + 1), level: 'warning' });
    expect(t.bridge.notify({ message: '👍'.repeat(BRIEF_LIMITS.text) }).id).toBeTruthy();
    const [cut, whole] = (await t.brief.read({})).replies;
    expect(cut).toMatchObject({ cut: true, level: 'warning', text: `${'👍'.repeat(BRIEF_LIMITS.text - 1)}…` });
    expect(whole).toMatchObject({ cut: false, text: '👍'.repeat(BRIEF_LIMITS.text) });
    expect(t.brief.item(n.id).item).toMatchObject({ kind: 'reply', cut: false });
  });

  it('a cut title is marked too, and the item has it whole', async () => {
    const t = setup();
    const title = `${'x'.repeat(400)} END`;
    const d = t.bridge.createDialog({ title, markdown: 'body', actions: ['Yes', 'No'] });
    const [q] = (await t.brief.read({})).questions;
    expect(q).toMatchObject({ text: 'body', cut: true });
    expect([...q.title!]).toHaveLength(BRIEF_LIMITS.title);
    expect(t.brief.item(d.id).item).toMatchObject({ title, text: 'body', cut: false });
  });

  it('a choice is whole or missing, and the brief says how many are', async () => {
    const t = setup();
    t.bridge.createDialog({ title: 'Which?', markdown: '', actions: ['x'.repeat(81), ...'abcdefghij'] });
    expect((await t.brief.read({})).questions[0]).toMatchObject({ text: 'Which?', choices: [...'abcdefgh'], moreChoices: 3, takesText: false, pageOnly: false });
  });

  it('a page-only question and one the user keeps out of the files are marked', async () => {
    const t = setup();
    t.bridge.enqueue({ type: 'message', text: 'secret', keep: false, instructions: 'x' });
    await t.take();
    const d = ask(t.bridge, '[in the window] Push?');
    t.bridge.notify({ message: 'secret too' });
    expect(await t.brief.read({})).toMatchObject({ questions: [{ id: d.id, text: 'Push?', pageOnly: true, leftOut: true }], replies: [{ leftOut: true }] });
  });

  it('an unknown item, or one of the server, is a 404 with a code', () => {
    const t = setup();
    const own = t.bridge.notify({ message: 'x', source: 'server' });
    for (const id of ['n-1', own.id]) {
      let caught: unknown;
      try {
        t.brief.item(id);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StoreError);
      expect(caught).toMatchObject({ status: 404, code: 'unknown-item' });
    }
  });
});
