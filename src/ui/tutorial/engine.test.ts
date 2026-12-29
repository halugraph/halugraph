import type { GraphDoc } from '../../shared/types';
import type { GraphState } from '../state/store';
import { makeGraph, makeNode, makeServerState } from '../test/fixtures';
import {
  IDLE_ENGINE,
  NO_EVENTS,
  PROGRESS_KEY,
  canGoNext,
  isSatisfied,
  parseProgress,
  readProgress,
  requiresAction,
  resumeIndex,
  transition,
  writeProgress,
  type EngineAction,
  type EngineState,
  type StoreView,
  type TutorialStep,
} from './engine';

function graphState(name: string, doc: GraphDoc): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null };
}

function view(docs: Record<string, GraphDoc> = {}, patch: Partial<StoreView> = {}): StoreView {
  return {
    graphs: Object.fromEntries(Object.entries(docs).map(([n, d]) => [n, graphState(n, d)])),
    selection: { graph: null, nodes: [], edges: [] },
    server: makeServerState(),
    ...patch,
  };
}

const hasButton = (s: StoreView, _e: unknown, ctx: { graph: string }) => !!s.graphs[ctx.graph]?.doc.nodes.some((n) => n.type === 'ui/button');

const STEPS: TutorialStep[] = [
  { id: 'welcome', title: 'Welcome', body: 'Hi' },
  { id: 'button', title: 'Add a button', body: 'Add it', advanceWhen: hasButton, rewindOnResume: true },
  { id: 'save', title: 'Save', body: 'Ctrl+S', advanceWhen: (_s, ev) => ev.saved > 0 },
  { id: 'agent', title: 'Agent', body: 'connect', allowNext: true, advanceWhen: (s) => !!s.server?.agent.connected },
  { id: 'manual', title: 'Manual', body: 'x', advanceWhen: hasButton, autoAdvance: false },
  { id: 'done', title: 'Done', body: 'Bye' },
];
const ctx = { graph: 'tutorial' };
const empty = view({ tutorial: makeGraph([makeNode('app', 'output')]) });
const withButton = view({ tutorial: makeGraph([makeNode('app', 'output'), makeNode('button1', 'ui/button')]) });

function run(state: EngineState, action: EngineAction, v: StoreView = empty) {
  return transition(state, action, STEPS, { view: v, ctx });
}

function startAt(index = 0, v: StoreView = empty) {
  return run(IDLE_ENGINE, { type: 'start', index }, v).state;
}

describe('progress persistence', () => {
  it('parses done / dismissed / step ids and treats junk as none', () => {
    expect(parseProgress(null)).toEqual({ kind: 'none' });
    expect(parseProgress('')).toEqual({ kind: 'none' });
    expect(parseProgress('   ')).toEqual({ kind: 'none' });
    expect(parseProgress('done')).toEqual({ kind: 'done' });
    expect(parseProgress('dismissed')).toEqual({ kind: 'dismissed' });
    expect(parseProgress('library-button')).toEqual({ kind: 'step', id: 'library-button' });
    expect(parseProgress(' save ')).toEqual({ kind: 'step', id: 'save' });
  });

  it('reads and writes localStorage under halugraph.tutorial.v1', () => {
    expect(PROGRESS_KEY).toBe('halugraph.tutorial.v1');
    expect(readProgress()).toEqual({ kind: 'none' });
    expect(writeProgress('save')).toBe(true);
    expect(localStorage.getItem('halugraph.tutorial.v1')).toBe('save');
    expect(readProgress()).toEqual({ kind: 'step', id: 'save' });
    writeProgress('dismissed');
    expect(readProgress()).toEqual({ kind: 'dismissed' });
  });

  it('survives storage that throws (private mode, quota)', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(readProgress(broken)).toEqual({ kind: 'none' });
    expect(writeProgress('done', broken)).toBe(false);
    expect(readProgress(null)).toEqual({ kind: 'none' });
    expect(writeProgress('done', null)).toBe(false);
  });
});

describe('step predicates', () => {
  it('requiresAction / canGoNext', () => {
    expect(requiresAction(STEPS[0])).toBe(false);
    expect(requiresAction(STEPS[1])).toBe(true);
    expect(requiresAction(STEPS[3])).toBe(false); // allowNext
    expect(requiresAction({ id: 'c', title: '', body: '', checklist: [{ label: 'x', done: () => false }] })).toBe(true);
    expect(canGoNext(STEPS[0], false)).toBe(true);
    expect(canGoNext(STEPS[1], false)).toBe(false);
    expect(canGoNext(STEPS[1], true)).toBe(true);
  });

  it('isSatisfied: advanceWhen, checklist (all items), neither → false, throwing → false', () => {
    expect(isSatisfied(STEPS[0], empty, NO_EVENTS, ctx)).toBe(false);
    expect(isSatisfied(STEPS[1], empty, NO_EVENTS, ctx)).toBe(false);
    expect(isSatisfied(STEPS[1], withButton, NO_EVENTS, ctx)).toBe(true);
    expect(isSatisfied(STEPS[2], empty, { ...NO_EVENTS, saved: 1 }, ctx)).toBe(true);
    const list: TutorialStep = {
      id: 'l',
      title: '',
      body: '',
      checklist: [
        { label: 'a', done: () => true },
        { label: 'b', done: (s) => hasButton(s, NO_EVENTS, ctx) },
      ],
    };
    expect(isSatisfied(list, empty, NO_EVENTS, ctx)).toBe(false);
    expect(isSatisfied(list, withButton, NO_EVENTS, ctx)).toBe(true);
    const boom: TutorialStep = {
      id: 'b',
      title: '',
      body: '',
      advanceWhen: () => {
        throw new Error('x');
      },
    };
    expect(isSatisfied(boom, empty, NO_EVENTS, ctx)).toBe(false);
  });
});

describe('transition', () => {
  it('start enters the step, persists it and runs onEnter', () => {
    const { state, effects } = run(IDLE_ENGINE, { type: 'start' });
    expect(state).toMatchObject({ status: 'running', index: 0, satisfied: false, pendingAdvance: false });
    expect(effects).toContainEqual({ type: 'enter', index: 0 });
    expect(effects).toContainEqual({ type: 'persist', progress: 'welcome' });
  });

  it('start clamps the index and resets the session', () => {
    expect(run(IDLE_ENGINE, { type: 'start', index: 99 }).state.index).toBe(STEPS.length - 1);
    expect(run(IDLE_ENGINE, { type: 'start', index: -3 }).state.index).toBe(0);
    const s = run({ ...startAt(1, withButton) }, { type: 'start' }).state;
    expect(s.completed).toEqual([]);
    expect(s.index).toBe(0);
  });

  it('entry counter increments on every step entry', () => {
    const a = startAt(0);
    const b = run(a, { type: 'next' }).state;
    const c = run(b, { type: 'back' }).state;
    expect(b.entry).toBe(a.entry + 1);
    expect(c.entry).toBe(b.entry + 1);
  });

  it('next is blocked on an unmet action step, skip is not', () => {
    const s = startAt(1);
    const blocked = run(s, { type: 'next' });
    expect(blocked.state).toBe(s);
    expect(blocked.effects).toEqual([]);
    const skipped = run(s, { type: 'skip' });
    expect(skipped.state.index).toBe(2);
    expect(skipped.effects).toContainEqual({ type: 'persist', progress: 'save' });
  });

  it('a requirement met while on the step marks it satisfied and schedules the auto-advance', () => {
    const s = startAt(1);
    const r = run(s, { type: 'check' }, withButton);
    expect(r.state).toMatchObject({ satisfied: true, pendingAdvance: true, index: 1 });
    expect(r.state.completed).toContain('button');
    expect(r.effects).toEqual([{ type: 'scheduleAdvance' }]);
    const fired = run(r.state, { type: 'advanceTimer' }, withButton);
    expect(fired.state.index).toBe(2);
    expect(fired.state.pendingAdvance).toBe(false);
  });

  it('check without a change returns the same state object (no re-render)', () => {
    const s = startAt(1);
    const r = run(s, { type: 'check' });
    expect(r.state).toBe(s);
    expect(r.effects).toEqual([]);
    const sat = run(s, { type: 'check' }, withButton).state;
    expect(run(sat, { type: 'check' }, withButton).state).toBe(sat);
  });

  it('undoing the action during the pause cancels the auto-advance', () => {
    const sat = run(startAt(1), { type: 'check' }, withButton).state;
    const undone = run(sat, { type: 'check' }, empty);
    expect(undone.state).toMatchObject({ satisfied: false, pendingAdvance: false });
    expect(undone.state.completed).not.toContain('button');
    expect(undone.effects).toEqual([{ type: 'cancelAdvance' }]);
    // the stale timer does nothing
    expect(run(undone.state, { type: 'advanceTimer' }).state).toBe(undone.state);
  });

  it('a step already satisfied on entry enables Next but does not auto-advance', () => {
    const s = startAt(1, withButton);
    expect(s).toMatchObject({ satisfied: true, pendingAdvance: false });
    expect(run(s, { type: 'next' }, withButton).state.index).toBe(2);
  });

  it('autoAdvance: false only enables Next', () => {
    const r = run(startAt(4), { type: 'check' }, withButton);
    expect(r.state).toMatchObject({ satisfied: true, pendingAdvance: false });
    expect(r.effects).toEqual([]);
  });

  it('events count per step and satisfy event-based steps', () => {
    const s = startAt(2);
    expect(s.events).toEqual(NO_EVENTS);
    const r = run(s, { type: 'event', name: 'saved' });
    expect(r.state.events.saved).toBe(1);
    expect(r.state).toMatchObject({ satisfied: true, pendingAdvance: true });
    // compileRequested does not satisfy the save step
    const other = run(s, { type: 'event', name: 'compileRequested' });
    expect(other.state.satisfied).toBe(false);
    expect(other.state.events.compileRequested).toBe(1);
  });

  it('events are reset when entering a step and ignored while idle', () => {
    const s = run(startAt(2), { type: 'event', name: 'saved' }).state;
    const back = run(s, { type: 'back' }, withButton).state;
    expect(back.events).toEqual(NO_EVENTS);
    expect(run(IDLE_ENGINE, { type: 'event', name: 'saved' }).state).toBe(IDLE_ENGINE);
    expect(run(IDLE_ENGINE, { type: 'check' }).state).toBe(IDLE_ENGINE);
  });

  it('a completed step stays completed when coming back to it (Back/Next through event steps)', () => {
    let s = run(startAt(2), { type: 'event', name: 'saved' }).state;
    s = run(s, { type: 'advanceTimer' }).state;
    expect(s.index).toBe(3);
    s = run(s, { type: 'back' }).state;
    expect(s).toMatchObject({ index: 2, satisfied: true, pendingAdvance: false });
    expect(run(s, { type: 'next' }).state.index).toBe(3);
  });

  it('allowNext steps can be left before the requirement and auto-advance when it is met', () => {
    const s = startAt(3);
    expect(canGoNext(STEPS[3], s.satisfied)).toBe(true);
    const connected = view({ tutorial: makeGraph() }, { server: makeServerState({ agent: { connected: true, waiting: true } }) });
    const r = run(s, { type: 'check' }, connected);
    expect(r.effects).toEqual([{ type: 'scheduleAdvance' }]);
  });

  it('back from the first step does nothing; next on the last finishes as done', () => {
    const first = startAt(0);
    expect(run(first, { type: 'back' }).state).toBe(first);
    const last = startAt(STEPS.length - 1);
    const r = run(last, { type: 'next' });
    expect(r.state.status).toBe('idle');
    expect(r.effects).toContainEqual({ type: 'persist', progress: 'done' });
    expect(r.effects).toContainEqual({ type: 'finished', reason: 'done' });
  });

  it('skip on the last step also finishes as done', () => {
    const r = run(startAt(STEPS.length - 1), { type: 'skip' });
    expect(r.state.status).toBe('idle');
    expect(r.effects).toContainEqual({ type: 'finished', reason: 'done' });
  });

  it('stop dismisses (persisted), cancels a pending advance, and is a no-op when idle', () => {
    const pending = run(startAt(1), { type: 'check' }, withButton).state;
    const r = run(pending, { type: 'stop', reason: 'dismissed' });
    expect(r.state.status).toBe('idle');
    expect(r.effects).toEqual([{ type: 'cancelAdvance' }, { type: 'persist', progress: 'dismissed' }, { type: 'finished', reason: 'dismissed' }]);
    expect(run(IDLE_ENGINE, { type: 'stop', reason: 'dismissed' }).effects).toEqual([]);
  });

  it('actions while idle are ignored', () => {
    for (const type of ['next', 'back', 'skip', 'advanceTimer'] as const) {
      expect(run(IDLE_ENGINE, { type }).state).toBe(IDLE_ENGINE);
    }
  });

  it('goto jumps to a step (by index), clamped', () => {
    const s = run(startAt(0), { type: 'goto', index: 3 }).state;
    expect(s.index).toBe(3);
    expect(run(s, { type: 'goto', index: 42 }).state.index).toBe(STEPS.length - 1);
  });

  it('works with an empty step list (nothing to run)', () => {
    const r = transition(IDLE_ENGINE, { type: 'start' }, [], { view: empty, ctx });
    expect(r.state.status).toBe('idle');
    expect(r.effects).toEqual([]);
  });
});

describe('resumeIndex', () => {
  it('resumes at the stored step', () => {
    expect(resumeIndex(STEPS, 'save', withButton, ctx)).toBe(2);
    expect(resumeIndex(STEPS, 'welcome', empty, ctx)).toBe(0);
  });

  it('rewinds to an earlier graph step whose result is gone (unsaved graph lost on reload)', () => {
    expect(resumeIndex(STEPS, 'save', empty, ctx)).toBe(1);
    // the step itself is not rewound to an earlier one when it is the first unmet one
    expect(resumeIndex(STEPS, 'button', empty, ctx)).toBe(1);
  });

  it('returns null for unknown step ids', () => {
    expect(resumeIndex(STEPS, 'renamed-in-a-later-version', empty, ctx)).toBeNull();
  });
});

describe('(chat first) steps that only wait for something: skipIfMet', () => {
  const connected = (s: StoreView) => !!s.server?.agent.connected;
  const CHAT: TutorialStep[] = [
    { id: 'say', title: 'Say', body: '', advanceWhen: hasButton, skipIfMet: true },
    { id: 'connect', title: 'Connect', body: '', advanceWhen: connected, skipIfMet: true },
    { id: 'result', title: 'Result', body: '' },
    { id: 'graph', title: 'Graph', body: '' },
    { id: 'talk', title: 'Talk', body: '', advanceWhen: connected, skipIfMet: true },
    { id: 'end', title: 'End', body: '' },
  ];
  const both = view({ tutorial: withButton.graphs.tutorial.doc }, { server: makeServerState({ agent: { connected: true, waiting: true } }) });
  const go = (state: EngineState, action: EngineAction, v: StoreView) => transition(state, action, CHAT, { view: v, ctx });
  const at = (index: number, v: StoreView = empty) => go(IDLE_ENGINE, { type: 'start', index }, v).state;

  it('what is met already is not entered, one after the other', () => {
    expect(at(0).index).toBe(0);
    expect(at(0, withButton).index).toBe(1);
    const all = go(IDLE_ENGINE, { type: 'start', index: 0 }, both);
    expect(all.state.index).toBe(2);
    expect(all.effects.filter((e) => e.type === 'persist')).toEqual([{ type: 'persist', progress: 'result' }]);
  });

  it('met while it waits: on at once, without the pause of the other steps', () => {
    const next = go(at(0), { type: 'check' }, withButton);
    expect(next.state).toMatchObject({ index: 1, pendingAdvance: false });
    expect(next.effects).not.toContainEqual({ type: 'scheduleAdvance' });
    expect(go(at(0), { type: 'check' }, both).state.index).toBe(2);
  });

  it('back never lands on one, and does nothing when there is no other', () => {
    const last = at(5, both);
    expect(go(last, { type: 'back' }, both).state.index).toBe(3);
    const first = at(2, both);
    expect(go(first, { type: 'back' }, both).state).toBe(first);
  });

  it('the last step is entered even when its requirement is met', () => {
    const only: TutorialStep[] = [CHAT[1]];
    expect(transition(IDLE_ENGINE, { type: 'start' }, only, { view: both, ctx }).state).toMatchObject({ status: 'running', index: 0 });
  });
});
