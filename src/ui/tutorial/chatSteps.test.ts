import type { LogEntry, ServerState } from '../../shared/types';
import { BRAND } from '../brand';
import { makeCompile, makeGraph, makeNode, makeServerState } from '../test/fixtures';
import { CHAT_STEPS, chatResumeStart, guideCard, stepNumber, type GuideFacts } from './chatSteps';
import { IDLE_ENGINE, resumeIndex, transition, type StoreView } from './engine';
import { TUTORIAL_STEPS } from './steps';
import { graphState } from './testing';

const said: LogEntry = { id: 'u', level: 'info', text: 'a metronome', source: 'user', createdAt: '2026-12-29T12:00:00.000Z' };
const here = { connected: true, waiting: true };
const step = (id: string) => CHAT_STEPS.find((s) => s.id === id)!;
const view = (server: Partial<ServerState> = {}, patch: Partial<StoreView> = {}): StoreView => ({ graphs: {}, selection: { graph: null, nodes: [], edges: [] }, server: makeServerState(server), ...patch });
const start = (server: Partial<ServerState>, index = 0) => CHAT_STEPS[transition(IDLE_ENGINE, { type: 'start', index }, CHAT_STEPS, { view: view(server), ctx: { graph: 'main' } }).state.index].id;
const card = (id: string, server: Partial<ServerState> = {}, patch: Partial<GuideFacts> = {}) =>
  guideCard(step(id), { server: makeServerState(server), launching: false, chat: true, graphInView: false, selectedNodes: 0, hasNodes: true, lost: false, ...patch });
const terminal = { id: 't', title: 'Claude Code', kind: 'agent' as const, agent: 'claude' as const, shell: 'default' as const, cols: 80, rows: 24, running: true, createdAt: '2026-12-29T12:00:00.000Z' };

it('the guide stands where the project does', () => {
  expect(start({})).toBe('chat-say');
  expect(start({ agent: here })).toBe('chat-say');
  expect(start({ log: [said] })).toBe('chat-connect');
  expect(start({ log: [said], agent: here })).toBe('chat-talk');
  const compiles = [makeCompile('1', { state: 'succeeded' })];
  // after a restart: an empty log, with and without an agent
  expect(start({ compiles })).toBe('chat-result');
  expect(start({ compiles, agent: here })).toBe('chat-result');
});

it('ids are its own, and none is a reserved progress value', () => {
  const ids = [...CHAT_STEPS, ...TUTORIAL_STEPS].map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(CHAT_STEPS.every((s) => s.id.startsWith('chat-'))).toBe(true);
  expect(CHAT_STEPS.map(stepNumber)).toEqual([null, null, null, null, '1 of 5', '2 of 5', '3 of 5', '4 of 5', '5 of 5']);
});

it('no text speaks as the AI, promises a time, or is empty', () => {
  const states: Partial<ServerState>[] = [{}, { log: [said], pendingEvents: 1 }, { log: [said], agent: here }, { agent: here }, { log: [said], agent: here, compiles: [makeCompile('1', { state: 'failed' })] }];
  for (const s of CHAT_STEPS)
    for (const server of states)
      for (const chat of [true, false]) {
        const { title, body } = card(s.id, server, { chat, hasNodes: chat });
        expect(title && body, s.id).toBeTruthy();
        expect(`${title} ${body}`, s.id).not.toMatch(/\b(I|I'm|my|we|minutes?|seconds?|almost|shortly)\b/i);
      }
});

it('choosing the AI says "waiting" only while a message waits', () => {
  expect(card('chat-connect', { log: [said], pendingEvents: 1 })).toMatchObject({ launcher: true, body: expect.stringContaining('Your message is waiting') });
  for (const server of [{}, { log: [said] }, { pendingEvents: 1 }]) expect(card('chat-connect', server).body).not.toContain('waiting');
});

describe('while the AI works', () => {
  const working = { log: [said], agent: here };
  it('the normal card, also while a newer build runs after a failed one', () => {
    expect(card('chat-talk', working)).toMatchObject({ title: 'Your message is with the AI', launcher: false });
    expect(card('chat-talk', { ...working, compiles: [makeCompile('2', { state: 'running' }), makeCompile('1', { state: 'failed' })] }).title).toBe('Your message is with the AI');
  });
  it('a failed build', () => {
    expect(card('chat-talk', { ...working, compiles: [makeCompile('2', { state: 'failed' })] }).title).toBe('This build failed');
  });
  it('the AI is gone: only when its terminal is, too — it may wait there for a permission', () => {
    expect(card('chat-talk', { log: [said] })).toMatchObject({ title: 'The agent is not connected any more', launcher: true });
    const heard = { connected: false, waiting: false, name: 'Claude Code', lastSeen: '2026-12-29T12:05:00.000Z' };
    expect(card('chat-talk', { log: [said], agent: heard, terminals: [terminal] })).toMatchObject({ title: 'Your message is with the AI', launcher: false });
    expect(card('chat-talk', { log: [said], terminals: [{ ...terminal, running: false }] }).launcher).toBe(true);
    expect(card('chat-talk', { log: [said], terminals: [terminal] }, { launching: true }).launcher).toBe(true);
  });
  it('its terminal runs and it has not said hello: the terminal, no second launcher', () => {
    for (const id of ['chat-connect', 'chat-talk'])
      expect(card(id, { log: [said], terminals: [terminal] }), id).toMatchObject({
        title: 'Claude Code is starting',
        body: expect.stringContaining('It may be asking something in its terminal: the line below the message box opens that.'),
        launcher: false,
        connect: 'Choose another AI',
      });
    expect(card('chat-connect', { log: [said], terminals: [terminal] }, { launching: true }).launcher).toBe(true);
  });
  it('*(auto start)* halugraph AI that started by itself: the guide waits with the user, there is nothing to choose', () => {
    for (const id of ['chat-connect', 'chat-talk']) {
      const c = card(id, { log: [said], terminals: [{ ...terminal, agent: 'opencode', ai: 'halugraph', auto: true }] });
      expect(c, id).toMatchObject({ title: 'halugraph AI is starting', body: 'It needs a moment. Messages wait until it is connected.', launcher: false });
      expect(c.connect, id).toBeUndefined();
    }
  });
  it('*(auto start)* while the page does not know whether it starts, or asks for it: no launcher that would go again', () => {
    for (const id of ['chat-connect', 'chat-talk', 'chat-compile'])
      for (const auto of ['maybe', 'yes'] as const) expect(card(id, { log: [said], pendingEvents: 1 }, { auto }).launcher, `${id} ${auto}`).toBe(false);
    expect(card('chat-connect', { log: [said] }, { auto: 'yes' }).title).toBe('halugraph AI is starting');
    expect(card('chat-connect', { log: [said] }, { auto: 'maybe' }).title).toBe('Looking for an AI');
    // an agent of the user's own on its way says more
    expect(card('chat-connect', { log: [said], terminals: [terminal] }, { auto: 'maybe' }).title).toBe('Claude Code is starting');
    expect(card('chat-connect', { log: [said] }, { auto: 'maybe', launching: true }).launcher).toBe(true);
  });
  it('an agent started by hand that went quiet is not called gone', () => {
    const agent = { connected: false, waiting: false, name: 'Codex', lastSeen: '2026-12-29T12:05:00.000Z' };
    expect(card('chat-talk', { log: [said], agent })).toEqual({
      title: 'Nothing heard from the agent for a while',
      body: 'If it still runs in your own terminal, look there; otherwise start it again.',
      launcher: false,
      ideas: [],
      connect: 'Start it again',
    });
  });
  it('names the line below only when it can open a terminal', () => {
    expect(card('chat-talk', working).body).not.toContain('line below');
    expect(card('chat-talk', { ...working, terminals: [terminal] }).body).toContain('the line below the message box opens that');
    expect(card('chat-talk', { ...working, terminals: [terminal] }, { chat: false }).body).not.toContain('line below');
  });
  it('a message after the failed build is with the AI', () => {
    const failed = makeCompile('1', { state: 'failed', finishedAt: '2026-12-29T12:10:00.000Z' });
    expect(card('chat-talk', { ...working, compiles: [failed] }).title).toBe('This build failed');
    const more = { ...said, id: 'v', text: 'fix it', createdAt: '2026-12-29T12:10:01.000Z' };
    expect(card('chat-talk', { ...working, log: [said, more], compiles: [failed] }).title).toBe('Your message is with the AI');
  });
  it('after a restart of halugraph', () => {
    expect(card('chat-talk', { agent: here }).title).toBe('Agent connected');
  });
});

it('a message that halugraph lost: the first step says so instead of asking again', () => {
  expect(card('chat-say', {}, { lost: true })).toMatchObject({ title: 'halugraph was restarted', ideas: [], resend: true });
  expect(card('chat-say').resend).toBeUndefined();
});

describe('Compile without an AI', () => {
  const met = (server: Partial<ServerState>, compileRequested = 1) => step('chat-compile').advanceWhen!(view(server), { saved: 0, compileRequested }, { graph: 'main' });
  it('offers the launcher and does not go on', () => {
    expect(card('chat-compile')).toMatchObject({ body: 'No AI is connected, so a build would wait. Choose one first.', launcher: true });
    expect(met({})).toBe(false);
  });
  it('with one, or with its terminal running: as usual', () => {
    for (const server of [{ agent: here }, { terminals: [terminal] }]) {
      expect(card('chat-compile', server).launcher).toBe(false);
      expect(met(server)).toBe(true);
      expect(met(server, 0)).toBe(false);
    }
  });
});

it('questions for the AI only when one is there; about a node only when one is selected in sight', () => {
  expect(card('chat-say').ideas).toEqual(BRAND.guide.ideas);
  expect(card('chat-graph').ideas).toEqual([]);
  expect(card('chat-graph', { agent: here }).ideas).toHaveLength(1);
  expect(card('chat-nodes', { agent: here }, { graphInView: true }).ideas).toEqual([]);
  expect(card('chat-nodes', { agent: here }, { selectedNodes: 1 }).ideas).toEqual([]);
  expect(card('chat-nodes', { agent: here }, { graphInView: true, selectedNodes: 1 }).ideas).toHaveLength(1);
  expect(card('chat-graph', {}, { hasNodes: false }).body).toContain('only its App node');
});

it('a node: goes on for an action the user changed, not for one the agent changed on disk, nor for a new node', () => {
  const doc = makeGraph([makeNode('a', 'ui/button', { action: 'one' })]);
  const edited = makeGraph([makeNode('a', 'ui/button', { action: 'two' })]);
  const met = (state: ReturnType<typeof graphState>) => step('chat-nodes').advanceWhen!(view({}, { graphs: { main: state } }), { saved: 0, compileRequested: 0 }, { graph: 'main' });
  expect(met(graphState('main', doc))).toBe(false);
  expect(met(graphState('main', edited))).toBe(false);
  expect(met(graphState('main', edited, { base: doc, dirty: true }))).toBe(true);
  expect(met(graphState('main', makeGraph([...doc.nodes, makeNode('b', 'ui/button', { action: 'x' })]), { base: doc, dirty: true }))).toBe(false);
});

describe('resuming', () => {
  const at = (id: string, server: Partial<ServerState>, isNew: boolean) => {
    const r = chatResumeStart(id, view(server), isNew);
    return r && CHAT_STEPS[resumeIndex(CHAT_STEPS, CHAT_STEPS[r.index].id, view(server), { graph: 'main' })!].id;
  };
  it('the stored step', () => {
    expect(at('chat-connect', { log: [said] }, true)).toBe('chat-connect');
    expect(at('chat-nodes', { compiles: [makeCompile('1', { state: 'succeeded' })] }, false)).toBe('chat-nodes');
    expect(at('chat-talk', {}, false)).toBe('chat-talk');
  });
  it('a project with nothing made and nothing said starts over; one without a build does not explain its app', () => {
    expect(at('chat-nodes', {}, true)).toBe('chat-say');
    expect(at('chat-nodes', { log: [said] }, false)).toBe('chat-talk');
  });
  it('a step of the tour is not one of the guide', () => {
    expect(chatResumeStart('explorer', view(), true)).toBeNull();
  });
});
