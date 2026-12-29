/**
 * *(tracked prompts, spec §6.7)* What the bridge gives to the stored conversation: which entries, `stored` before every
 * event, what a left-out message or answer takes with it (turns, dialogs, tasks, consumers, compiles), and `forget`.
 * The bridge has no file access: `record` is a plain function here. Over HTTP and MCP: conversationRoutes.test.ts.
 */
import type { ConversationEntry } from '../shared/conversation';
import type { AgentEvent, LogEntry, NotificationEntry } from '../shared/types';
import { AgentBridge, type NewAgentEvent } from './bridge';
import { LEFT_OUT_NOTE } from './instructions';

const MARK = 'zanzibar';
const bridges: AgentBridge[] = [];
afterEach(() => bridges.splice(0).forEach((b) => b.dispose()));

function setup(accept: (e: ConversationEntry) => boolean = () => true) {
  const kept: ConversationEntry[] = [];
  const bridge = new AgentBridge({
    root: '/p',
    record: (e) => {
      if (!accept(e)) return false;
      kept.push(e);
      return true;
    },
  });
  bridges.push(bridge);
  return { bridge, kept };
}

/** What `POST /api/agent/message` does with the bridge. */
function say(b: AgentBridge, text: string, keep?: false) {
  const event = b.enqueue({ type: 'message', text, instructions: 'do it', ...(keep === false ? { keep } : {}) } as NewAgentEvent, { mcpInstructions: 'do it (mcp)' });
  return { event, line: b.log({ source: 'user', text, keep, eventId: event.id }) };
}
const take = (b: AgentBridge, consumer?: string): Promise<AgentEvent> => b.wait(0, consumer ? { consumer, transport: 'mcp' } : {}).promise;
const from = (kept: ConversationEntry[]) => kept.map((e) => `${e.from}:${e.text}`);

describe('what is recorded', () => {
  it('a user line with its context and origin; not the lines of the agent and the server', () => {
    const { bridge, kept } = setup();
    const line = bridge.log({ source: 'user', text: 'hi', context: { graph: 'main', nodes: ['a'] }, origin: 'review' });
    expect(kept).toEqual([{ id: line.id, from: 'user', at: line.createdAt, text: 'hi', context: { graph: 'main', nodes: ['a'] }, origin: 'review' }]);
    expect(line).toEqual({ id: line.id, level: 'info', source: 'user', text: 'hi', createdAt: line.createdAt, stored: true });
    for (const source of ['agent', 'server'] as const) expect(bridge.log({ source, text: 'x' })).not.toHaveProperty('stored');
    expect(kept).toHaveLength(1);
  });

  it('agent notifications, with title and level; not the server’s, not exactly "Agent ready"', () => {
    const { bridge, kept } = setup();
    const n = bridge.notify({ message: 'done', title: 'T', level: 'success' });
    bridge.notify({ message: 'plain' });
    expect(kept).toMatchObject([{ id: n.id, from: 'agent', at: n.createdAt, text: 'done', title: 'T', level: 'success' }, { text: 'plain' }]);
    expect(kept[1]).not.toHaveProperty('level');
    expect(kept[1]).not.toHaveProperty('title');
    expect(bridge.notify({ message: 'Agent ready' })).not.toHaveProperty('stored');
    expect(bridge.notify({ message: 'x', source: 'server' })).not.toHaveProperty('stored');
    expect(kept).toHaveLength(2);
    expect(bridge.notify({ message: 'Agent ready: 3 graphs' }).stored).toBe(true);
  });

  it('a question when it opens, its answer when it comes; "OK" on a say is nothing, a text on one is', () => {
    const { bridge, kept } = setup();
    const q = bridge.createDialog({ title: 'Key?', markdown: 'which', actions: ['C', 'D'] });
    expect(q.stored).toBe(true);
    const a = bridge.answerDialog(q.id, 'D', 'because');
    expect(kept).toEqual([
      { id: q.id, from: 'question', at: q.createdAt, text: 'which', title: 'Key?', kind: 'ask', choices: ['C', 'D'] },
      { id: q.id, from: 'answer', at: a.answer!.answeredAt, text: 'because', title: 'Key?', action: 'D' },
    ]);
    const s = bridge.createDialog({ title: 'Report', markdown: 'long' });
    bridge.answerDialog(s.id, 'OK', ' ');
    expect(kept).toHaveLength(3);
    const t = bridge.createDialog({ title: 'Report', markdown: 'long', kind: 'say', input: {} });
    bridge.answerDialog(t.id, 'OK', 'thanks');
    expect(from(kept).slice(3)).toEqual(['question:long', 'answer:thanks']);
    const server = bridge.createDialog({ title: 'x', markdown: '' }, 'server');
    bridge.answerDialog(server.id, 'OK', 'y');
    bridge.cancelDialog(bridge.createDialog({ title: 'z', markdown: 'withdrawn' }).id);
    expect(from(kept).slice(5)).toEqual(['question:withdrawn']);
  });

  it('a task without a compile that ends done or failed, once', () => {
    const { bridge, kept } = setup();
    const ids = ['done', 'failed', 'cancelled'].map((state) => {
      const { id } = bridge.startTask({ title: `T ${state}` });
      bridge.updateTask(id, { text: 'step' });
      bridge.updateTask(id, { text: 'question', state: 'blocked' });
      const ended = bridge.updateTask(id, { text: 'result', state });
      expect(ended.stored).toBe(state === 'cancelled' ? undefined : true);
      bridge.updateTask(id, { text: 'result', state });
      return id;
    });
    bridge.cancelTask(bridge.startTask({ title: 'c' }).id);
    const c = bridge.startTask({ title: 'compile', compileId: '20260101-000000' });
    bridge.endTask(c.id, 'done', 'built', { event: true });
    expect(kept).toEqual([
      { id: ids[0], from: 'task', at: bridge.task(ids[0]).finishedAt, text: 'result', title: 'T done', state: 'done' },
      { id: ids[1], from: 'task', at: bridge.task(ids[1]).finishedAt, text: 'result', title: 'T failed', state: 'failed' },
    ]);
  });

  it('`stored` is set before the events; absent when the store refuses and without a store', () => {
    const { bridge } = setup();
    const seen: (boolean | undefined)[] = [];
    bridge.on('log', (e: LogEntry) => seen.push(e.stored));
    bridge.on('notification', (n: NotificationEntry) => seen.push(n.stored));
    bridge.on('change', () => {
      const d = bridge.getState().dialogs[0];
      if (d) seen.push(d.stored);
    });
    bridge.log({ source: 'user', text: 'a' });
    bridge.notify({ message: 'b' });
    bridge.createDialog({ title: 't', markdown: '' });
    expect(seen).toEqual([true, true, true]);
    for (const b of [setup(() => false).bridge, new AgentBridge()]) {
      bridges.push(b);
      expect(b.log({ source: 'user', text: 'a' })).not.toHaveProperty('stored');
      expect(b.notify({ message: 'b' })).not.toHaveProperty('stored');
      expect(b.createDialog({ title: 't', markdown: '' })).not.toHaveProperty('stored');
    }
  });
});

describe('leaving out', () => {
  it('a message: its line, the replies until the next wait; both texts end with the note; the next message is stored', async () => {
    const { bridge, kept } = setup();
    const { line } = say(bridge, MARK, false);
    expect(line.stored).toBe(false);
    const event = await take(bridge);
    expect(event).toMatchObject({ keep: false, instructions: `do it\n${LEFT_OUT_NOTE}` });
    expect(bridge.inDialect(event, 'mcp').instructions).toBe(`do it (mcp)\n${LEFT_OUT_NOTE}`);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(bridge.turn()?.leftOut).toBe(true);
    expect(kept).toEqual([]);
    say(bridge, 'next');
    const next = await take(bridge);
    expect(next.instructions).toBe('do it');
    expect(bridge.turn()).not.toHaveProperty('leftOut');
    bridge.notify({ message: 'reply' });
    expect(from(kept)).toEqual(['user:next', 'agent:reply']);
  });

  it('hello ends it, a requeue of the event too; delivered again it holds again, with one note', async () => {
    const { bridge } = setup();
    say(bridge, MARK, false);
    const event = await take(bridge);
    bridge.requeue(event);
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
    const again = await take(bridge);
    expect(again.instructions).toBe(`do it\n${LEFT_OUT_NOTE}`);
    expect(bridge.notify({ message: 'x' }).stored).toBe(false);
    bridge.hello('A');
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
  });

  it('any left-out consumer holds back notifications and dialogs, also those of another one', async () => {
    const { bridge } = setup();
    say(bridge, MARK, false);
    await take(bridge, 'mcp:1');
    expect(bridge.notify({ message: 'x' }).stored).toBe(false);
    expect(bridge.createDialog({ title: 't', markdown: '' }, 'agent', { consumer: 'mcp:2' }).stored).toBe(false);
    expect(bridge.createDialog({ title: 't', markdown: MARK }, 'agent', { consumer: 'mcp:1' }).stored).toBe(false);
  });

  it('a session that closes in a left-out turn: its next connection is still left out, until a wait or a hello', async () => {
    const { bridge } = setup();
    say(bridge, MARK, false);
    await take(bridge, 'mcp:1');
    bridge.forgetConsumer('mcp:1');
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(bridge.createDialog({ title: 't', markdown: MARK }, 'agent', { consumer: 'mcp:2' }).stored).toBe(false);
    await take(bridge, 'mcp:2');
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
  });

  it('a blocked ask answered with keep false: the answer, the turn and the opener; a normal one before it stays', async () => {
    const { bridge, kept } = setup();
    say(bridge, 'hi');
    await take(bridge);
    const d = bridge.createDialog({ title: 'Password?', markdown: 'which' });
    const waiter = bridge.waitDialog(d.id, 5000, { consumer: 'cli' });
    expect(bridge.answerDialog(d.id, 'OK', MARK, { keep: false }).stored).toBe(true); // its question stays stored
    await waiter.promise;
    expect(bridge.turn()?.leftOut).toBe(true);
    expect(bridge.dialogLeftOut(d.id)).toBe(true);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(bridge.startTask({ title: MARK }).stored).toBe(false);
    expect(from(kept)).toEqual(['user:hi', 'question:which']);
  });

  it('an unblocked one: from its event on; a compile request before that is an ordinary one', async () => {
    const { bridge, kept } = setup();
    say(bridge, 'hi');
    await take(bridge);
    const d = bridge.createDialog({ title: 'Password?', markdown: 'which' });
    bridge.answerDialog(d.id, 'OK', MARK, { keep: false });
    expect(bridge.turn()).not.toHaveProperty('leftOut');
    const event = await take(bridge);
    expect(event).toMatchObject({ type: 'answer', keep: false, text: MARK });
    expect(event.instructions.endsWith(LEFT_OUT_NOTE)).toBe(true);
    expect(bridge.turn()?.leftOut).toBe(true);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(JSON.stringify(kept)).not.toContain(MARK);
  });

  it('reading the answer or the queue hands it over too', async () => {
    const { bridge } = setup();
    const d = bridge.createDialog({ title: 'q', markdown: '' });
    bridge.answerDialog(d.id, 'OK', MARK, { keep: false });
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
    await bridge.waitDialog(d.id, 0).promise; // the UI reads it
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
    await bridge.waitDialog(d.id, 0, { consumer: 'cli' }).promise;
    expect(bridge.notify({ message: 'x' }).stored).toBe(false);
    bridge.hello();
    bridge.peek();
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
    bridge.peek({ consumer: 'cli' });
    expect(bridge.notify({ message: 'x' }).stored).toBe(false);
  });

  it('a dialog opened in a left-out turn: its question, its ordinary answer and what follows', async () => {
    const { bridge, kept } = setup();
    say(bridge, MARK, false);
    await take(bridge);
    const d = bridge.createDialog({ title: MARK, markdown: MARK, actions: ['A', 'B'] });
    say(bridge, 'next');
    await take(bridge);
    bridge.answerDialog(d.id, 'A', MARK);
    expect(bridge.notify({ message: 'reply to next' }).stored).toBe(true);
    const event = await take(bridge);
    expect(event).toMatchObject({ type: 'answer', keep: false });
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(from(kept)).toEqual(['user:next', 'agent:reply to next']);
  });

  it('a task started in a left-out turn: its result, and every notification while it is open', async () => {
    const { bridge, kept } = setup();
    say(bridge, MARK, false);
    await take(bridge);
    const task = bridge.startTask({ title: MARK });
    expect(task.stored).toBe(false);
    await take(bridge); // the lead waits again
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    expect(bridge.updateTask(task.id, { text: MARK, state: 'done' }).stored).toBe(false);
    const event = await take(bridge);
    expect(event.type).toBe('task');
    expect(event.instructions.endsWith(LEFT_OUT_NOTE)).toBe(true);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    await take(bridge);
    expect(bridge.notify({ message: 'free' }).stored).toBe(true);
    expect(from(kept)).toEqual(['agent:free']);
  });

  it('a stored task whose question got a left-out answer: its result is left out', async () => {
    const { bridge, kept } = setup();
    const inTurn = async (withTurn: boolean) => {
      if (withTurn) say(bridge, 'go');
      await take(bridge);
      const task = bridge.startTask({ title: 'T' });
      bridge.updateTask(task.id, { text: 'which password?', state: 'blocked' });
      expect((await take(bridge)).type).toBe('task');
      const d = bridge.createDialog({ title: 'q', markdown: '' });
      const w = bridge.waitDialog(d.id, 5000, { consumer: 'cli' });
      bridge.answerDialog(d.id, 'OK', MARK, { keep: false });
      await w.promise;
      bridge.updateTask(task.id, { text: `use ${MARK}` });
      await take(bridge);
      expect(bridge.updateTask(task.id, { text: MARK, state: 'done' }).stored).toBe(false);
      await take(bridge);
      bridge.hello();
    };
    await inTurn(true);
    await inTurn(false);
    expect(JSON.stringify(kept)).not.toContain(MARK);
  });

  it('a compile requested in a left-out turn: its event, and a task that builds it', async () => {
    const { bridge } = setup();
    const id = '20260101-000000';
    bridge.leaveOutCompile(id);
    bridge.enqueue({ type: 'compile', compileId: id, instructions: 'build' } as unknown as NewAgentEvent);
    const event = await take(bridge);
    expect(event.instructions).toBe(`build\n${LEFT_OUT_NOTE}`);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    const task = bridge.startTask({ title: 'Compile', compileId: id });
    expect(task).not.toHaveProperty('stored');
    expect(bridge.taskLeftOut(task.id)).toBe(true);
    await take(bridge);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    bridge.endTask(task.id, 'done', 'built', { event: true });
    await take(bridge);
    expect(bridge.notify({ message: MARK }).stored).toBe(false);
    await take(bridge);
    expect(bridge.notify({ message: 'x' }).stored).toBe(true);
  });
});

describe('an agent that uses both transports', () => {
  it('a left-out message of one holds back the dialogs and tasks of the other', async () => {
    const { bridge, kept } = setup();
    say(bridge, MARK, false);
    await take(bridge, 'mcp:77');
    const d = bridge.createDialog({ title: MARK, markdown: MARK });
    expect(d.stored).toBe(false);
    const t = bridge.startTask({ title: MARK });
    await take(bridge, 'mcp:77'); // its turn ends, the task goes on
    expect(bridge.createDialog({ title: MARK, markdown: 'a worker asks' }).stored).toBe(false);
    bridge.answerDialog(d.id, 'OK', MARK);
    bridge.updateTask(t.id, { text: MARK, state: 'done' });
    expect(kept).toEqual([]);
    await take(bridge); // the answer
    await take(bridge); // the task
    await take(bridge);
    expect(bridge.createDialog({ title: 'free', markdown: 'again' }).stored).toBe(true);
  });
});

describe('a command-line agent that is gone', () => {
  const LIMIT = 90_000;
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());
  const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms);
  const stored = (b: AgentBridge): boolean | undefined => b.notify({ message: 'x' }).stored;
  /** The command-line agent took a left-out message. */
  const leftOut = async (terminal?: string) => {
    const s = setup();
    say(s.bridge, MARK, false);
    await s.bridge.wait(0, { terminal }).promise;
    expect(s.bridge.anyLeftOut()).toBe(true);
    return s;
  };
  /** Another agent, over MCP, says hello and takes an ordinary message. */
  const successor = async (b: AgentBridge, hello = true): Promise<AgentEvent> => {
    if (hello) b.hello('New', 'mcp', 'mcp:1');
    say(b, 'go on');
    return take(b, 'mcp:1');
  };

  it('silent for the presence limit, and another agent took a later message: over', async () => {
    const { bridge } = await leftOut();
    await successor(bridge);
    expect(stored(bridge)).toBe(false); // not silent long enough
    later(LIMIT - 1);
    expect(stored(bridge)).toBe(false);
    later(2);
    expect(stored(bridge)).toBe(true);
    expect(bridge.createDialog({ title: 't', markdown: '' }, 'agent', { consumer: 'mcp:1' }).stored).toBe(true);
  });

  it('silence alone, a hello alone, a taker without a hello, another left-out message or one it never got: not over', async () => {
    const { bridge } = await leftOut();
    later(LIMIT * 2);
    expect(stored(bridge)).toBe(false);
    await successor(bridge, false);
    expect(stored(bridge)).toBe(false);
    bridge.hello('New', 'mcp', 'mcp:1');
    expect(stored(bridge)).toBe(false);
    say(bridge, MARK, false);
    const event = await take(bridge, 'mcp:1');
    bridge.requeue(event, { drop: true });
    expect(stored(bridge)).toBe(false);
    const undelivered = await successor(bridge);
    expect(bridge.anyLeftOut()).toBe(false);
    bridge.requeue(undelivered);
    expect(bridge.anyLeftOut()).toBe(true);
  });

  it('each request starts the limit again, also one after the end; another terminal is another agent', async () => {
    const { bridge } = await leftOut('t1-aaaaaa');
    await successor(bridge);
    later(LIMIT - 1);
    bridge.touch({ consumer: 'cli', terminal: 't1-aaaaaa' });
    later(2);
    expect(bridge.anyLeftOut()).toBe(true);
    bridge.touch({ consumer: 'cli', terminal: 't2-bbbbbb' });
    later(LIMIT);
    expect(bridge.anyLeftOut()).toBe(false);
    bridge.touch({ consumer: 'cli', terminal: 't2-bbbbbb' });
    expect(bridge.anyLeftOut()).toBe(false);
    bridge.touch({ consumer: 'cli' }); // it was only silent
    expect(bridge.anyLeftOut()).toBe(true);
  });

  it('a call it still blocks in, an open task and a compile it works on keep it', async () => {
    const { bridge } = await leftOut();
    await successor(bridge);
    const { id } = bridge.createDialog({ title: 't', markdown: '' });
    const call = bridge.waitDialog(id, 1_000_000, { consumer: 'cli' });
    later(LIMIT * 5);
    expect(bridge.anyLeftOut()).toBe(true);
    call.cancel();
    later(LIMIT - 1);
    expect(bridge.anyLeftOut()).toBe(true);
    const task = bridge.startTask({ title: 'T' });
    later(2);
    expect(bridge.anyLeftOut()).toBe(true);
    bridge.updateTask(task.id, { text: 'x', state: 'cancelled' });
    expect(bridge.anyLeftOut()).toBe(false);
    bridge.setAgentCompile('20260101-000000');
    expect(bridge.anyLeftOut()).toBe(true);
    bridge.compileEnded('20260101-000000');
    expect(bridge.anyLeftOut()).toBe(false);
  });

  it('its terminal ended: over at once; another terminal, or an unknown one, says nothing', async () => {
    const { bridge } = await leftOut('t1-aaaaaa');
    bridge.terminalEnded('t2-bbbbbb');
    expect(bridge.anyLeftOut()).toBe(true);
    bridge.terminalEnded('t1-aaaaaa');
    expect(bridge.anyLeftOut()).toBe(false);
    bridge.touch({ consumer: 'cli' }); // it outlived its terminal (tmux)
    expect(bridge.anyLeftOut()).toBe(true);
    const other = (await leftOut()).bridge;
    other.terminalEnded('t1-aaaaaa');
    expect(other.anyLeftOut()).toBe(true);
  });

  it('its terminal ended while it blocked in a question: the end of that call does not bring it back', async () => {
    const { bridge } = await leftOut('t1-aaaaaa');
    const { id } = bridge.createDialog({ title: 't', markdown: '' }, 'agent', { consumer: 'cli' });
    const call = bridge.waitDialog(id, 1_000_000, { consumer: 'cli', terminal: 't1-aaaaaa' });
    bridge.terminalEnded('t1-aaaaaa');
    call.cancel();
    expect(bridge.anyLeftOut()).toBe(false);
  });

  it('its terminal ended with a task open: what others say is stored again; a request from that terminal brings it back', async () => {
    const { bridge } = await leftOut('t1-aaaaaa');
    bridge.startTask({ title: 'do it' }, { consumer: 'cli' });
    bridge.terminalEnded('t1-aaaaaa');
    bridge.hello('B', 'mcp', 'mcp:1');
    expect(bridge.createDialog({ title: 'free', markdown: '' }, 'agent', { consumer: 'mcp:1' }).stored).not.toBe(false);
    bridge.touch({ consumer: 'cli', terminal: 't1-aaaaaa' });
    expect(bridge.createDialog({ title: 'held', markdown: '' }, 'agent', { consumer: 'mcp:1' }).stored).toBe(false);
  });

  it('two agents in two terminals read it: the end of one is not the end of both', async () => {
    const { bridge } = await leftOut('t1-aaaaaa');
    say(bridge, MARK, false);
    bridge.peek({ consumer: 'cli', terminal: 't2-bbbbbb' });
    bridge.terminalEnded('t1-aaaaaa');
    bridge.terminalEnded('t2-bbbbbb');
    expect(bridge.anyLeftOut()).toBe(true);
  });

  it('an MCP session is over with its connection only', async () => {
    const { bridge } = setup();
    bridge.hello('A', 'mcp', 'mcp:1');
    bridge.hello('B', 'mcp', 'mcp:2');
    say(bridge, MARK, false);
    await take(bridge, 'mcp:1');
    say(bridge, 'go on');
    await take(bridge, 'mcp:2');
    later(LIMIT * 2);
    expect(bridge.anyLeftOut()).toBe(true);
  });
});

describe('a question from before the user stored', () => {
  it('its later answer does not write its title', () => {
    let on = false;
    const { bridge, kept } = setup(() => on);
    const d = bridge.createDialog({ title: `Is ${MARK} it?`, markdown: '' });
    on = true;
    bridge.answerDialog(d.id, 'OK', 'yes');
    expect(from(kept)).toEqual(['answer:yes']);
    expect(JSON.stringify(kept)).not.toContain(MARK);
  });
});

describe('forget', () => {
  it('a message whose line left the log: no later compile quotes it', async () => {
    const { bridge } = setup();
    const { line, event } = say(bridge, MARK);
    await take(bridge);
    for (let i = 0; i < 500; i++) bridge.log({ text: `l${i}` });
    expect(bridge.getState().log.some((l) => l.id === line.id)).toBe(false);
    expect(bridge.unquote(line.id)).toBe(MARK);
    expect(bridge.turnById(event.id)?.firstLine).toBe('');
    expect(bridge.unquote(line.id)).toBe(MARK); // a delete that is tried again
    expect(bridge.forget(line.id)).toEqual({ found: true, firstLine: MARK });
    expect(bridge.unquote(line.id)).toBeUndefined();
  });

  it('`quote: false`: a message no compile may quote, delivered at once or later', async () => {
    const { bridge } = setup();
    const e = { type: 'message', text: MARK, instructions: 'x' } as NewAgentEvent;
    bridge.enqueue(e, { quote: false });
    await take(bridge);
    expect(bridge.turn()?.firstLine).toBe('');
    const waiting = bridge.wait(1000).promise;
    bridge.enqueue(e, { quote: false });
    await waiting;
    expect(bridge.turn()?.firstLine).toBe('');
  });

  it('`quote: unless-stored`: the turn says so, delivered at once or later', async () => {
    const { bridge } = setup();
    const e = { type: 'message', text: MARK, instructions: 'x' } as NewAgentEvent;
    bridge.enqueue(e, { quote: 'unless-stored' });
    await take(bridge);
    expect(bridge.turn()).toMatchObject({ firstLine: MARK, unlessStored: true });
    bridge.enqueue(e);
    await take(bridge);
    expect(bridge.turn()).not.toHaveProperty('unlessStored');
  });

  it('a line, a notification, an ended task: gone from the state; unknown and never stored ones stay', async () => {
    const { bridge } = setup();
    const { line, event } = say(bridge, `${MARK}\nmore`);
    const n = bridge.notify({ message: 'n' });
    const t = bridge.startTask({ title: 't' });
    expect(bridge.forget(t.id)).toEqual({ found: false }); // still open
    bridge.updateTask(t.id, { text: 'r', state: 'done' });
    const agentLine = bridge.log({ text: 'a' });
    await take(bridge);
    expect(bridge.turn()?.firstLine).toBe(MARK);
    expect(bridge.forget(line.id)).toEqual({ found: true, firstLine: MARK });
    expect(bridge.turnById(event.id)?.firstLine).toBe(''); // no later compile quotes it
    expect(bridge.forget(n.id)).toEqual({ found: true });
    expect(bridge.forget(t.id)).toEqual({ found: true });
    expect(bridge.forget(agentLine.id)).toEqual({ found: false });
    expect(bridge.forget('nope')).toEqual({ found: false });
    const s = bridge.getState();
    expect([s.log.map((l) => l.id), s.notifications, s.tasks]).toEqual([[agentLine.id], [], []]);
    expect(bridge.task(t.id).state).toBe('done'); // the agent may still ask for it
  });

  it('a message whose event still waits: delivered, without a first line', async () => {
    const { bridge } = setup();
    const { line } = say(bridge, MARK);
    bridge.forget(line.id);
    expect(await take(bridge)).toMatchObject({ type: 'message', text: MARK });
    expect(bridge.turn()?.firstLine).toBe('');
  });

  it('a question: it stays open, its later answer is not stored', () => {
    const { bridge, kept } = setup();
    const d = bridge.createDialog({ title: 'q', markdown: 'm' });
    expect(bridge.forget(d.id)).toEqual({ found: true });
    expect(bridge.openDialogs()[0].stored).toBe(false);
    bridge.answerDialog(d.id, 'OK', 'later');
    expect(from(kept)).toEqual(['question:m']);
    expect(bridge.dialogLeftOut(d.id)).toBe(false);
  });

  it('storedIds: every stored entry of this run', () => {
    const { bridge } = setup();
    const { line } = say(bridge, 'a');
    say(bridge, 'b', false);
    const n = bridge.notify({ message: 'n' });
    const d = bridge.createDialog({ title: 'q', markdown: 'm' });
    const t = bridge.startTask({ title: 't' });
    bridge.updateTask(t.id, { text: 'r', state: 'done' });
    expect(bridge.storedIds().sort()).toEqual([line.id, n.id, d.id, t.id].sort());
  });
});
