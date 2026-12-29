/** tasks.ts (spec §6.6): the state table cell by cell, repeated calls, cutting, the limits, the ids. */
import type { TaskState } from '../shared/types';
import { isStoreError } from './paths';
import { MAX_ENDED_TASKS, MAX_OPEN_TASKS, MAX_TASK_TEXT, TASK_STATES, TaskBoard } from './tasks';

const C = '20260928-181500';
const END = ['done', 'failed', 'cancelled'] as const;

/** A board whose clock moves one second with every reading. */
function make(ids?: string[]): TaskBoard {
  let t = Date.parse('2026-01-01T00:00:00.000Z');
  return new TaskBoard(() => new Date((t += 1000)), ids ? () => ids.shift()! : undefined);
}

function refusal(fn: () => unknown): { status: number; error: string; hint?: string } {
  try {
    fn();
  } catch (err) {
    if (isStoreError(err)) return { status: err.status, error: err.message, hint: err.hint };
    throw err;
  }
  throw new Error('expected a refusal');
}

/** A task brought into `state` by an agent (`compile`: through its compile). */
function inState(b: TaskBoard, state: TaskState, compile = false): string {
  const { id } = b.start({ title: 'x', ...(compile ? { compileId: C } : {}) });
  if (state === 'blocked') b.update(id, { text: 'q', state });
  else if (state !== 'running') {
    if (compile) b.end(id, state, 'r');
    else b.update(id, { text: 'r', state });
  }
  expect(b.record(id)!.task.state).toBe(state);
  return id;
}

describe('starting', () => {
  it('a running task with a random id, the defaults, one line of title', () => {
    const b = make();
    const t = b.start({ title: '  Add\n a \u0007 reverb  ' });
    expect(t).toEqual({ id: expect.stringMatching(/^task-[0-9a-f]{8}$/), kind: 'worker', title: 'Add a reverb', state: 'running', startedAt: t.updatedAt, updatedAt: t.startedAt });
    expect(b.start({ title: 'é'.repeat(121), kind: 'workflow' })).toMatchObject({ kind: 'workflow', title: `${'é'.repeat(119)}…` });
    expect(b.start({ title: 'x', kind: null, compileId: null }).compileId).toBeUndefined();
  });

  it('an id in use is not given out again', () => {
    const b = make(['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb']);
    expect([b.start({ title: 'a' }).id, b.start({ title: 'b' }).id]).toEqual(['task-aaaaaaaa', 'task-bbbbbbbb']);
  });

  it('bad input adds nothing', () => {
    const b = make();
    for (const title of [undefined, null, 5, '', ' \n ', '\u0007']) expect(refusal(() => b.start({ title }))).toMatchObject({ status: 400, error: '"title" must be a non-empty string' });
    expect(refusal(() => b.start({ title: 'x', kind: 'robot' }))).toMatchObject({ status: 400, hint: 'Use one of: worker, workflow.' });
    for (const compileId of ['', ' ', 5]) expect(refusal(() => b.start({ title: 'x', compileId })).status).toBe(400);
    expect(b.list()).toEqual([]);
  });

  it(`at most ${MAX_OPEN_TASKS} open; an ended one makes room`, () => {
    const b = make();
    const ids = Array.from({ length: MAX_OPEN_TASKS }, (_, i) => b.start({ title: `t${i}` }).id);
    b.update(ids[1], { text: 'q', state: 'blocked' });
    expect(refusal(() => b.start({ title: 'x' }))).toEqual({ status: 409, error: '8 tasks are already open', hint: 'Wait until one ends, or do this work yourself.' });
    b.end(ids[1], 'cancelled');
    expect(b.start({ title: 'x' }).state).toBe('running');
  });

  it('one open compile task at a time; other tasks do not count', () => {
    const b = make();
    b.start({ title: 'other' });
    const { id } = b.start({ title: 'x', compileId: C });
    expect(b.openCompileTask()?.id).toBe(id);
    expect(refusal(() => b.start({ title: 'y', compileId: '20260928-181501' })).error).toBe(`task ${id} already builds compile ${C}`);
    b.start({ title: 'another' });
    b.end(id, 'failed');
    expect(b.openCompileTask()).toBeUndefined();
    b.start({ title: 'y', compileId: '20260928-181501' });
  });

  it('only a task without a compile keeps its turn; drop forgets a task', () => {
    const b = make();
    const a = b.start({ title: 'a' }, 'ev-1').id;
    const c = b.start({ title: 'c', compileId: C }, 'ev-1').id;
    expect(b.record(a)!.turnId).toBe('ev-1');
    expect(b.record(c)!.turnId).toBeUndefined();
    b.drop(c);
    expect(b.list().map((t) => t.id)).toEqual([a]);
  });
});

describe('the state table: updates by an agent', () => {
  for (const from of TASK_STATES) {
    for (const to of TASK_STATES) {
      for (const compile of [false, true]) {
        const ended = from !== 'running' && from !== 'blocked';
        const ends = to !== 'running' && to !== 'blocked';
        const result = ended ? (from === to ? 'unchanged' : 'has ended') : compile && ends ? 'builds a compile' : to;
        it(`${from}${compile ? ' (a compile)' : ''} → ${to}: ${result}`, () => {
          const b = make();
          const id = inState(b, from, compile);
          const before = structuredClone(b.record(id)!.task);
          const go = () => b.update(id, { text: 'new', state: to });
          if (result === 'unchanged') {
            expect(go()).toEqual({ task: before, changed: false });
          } else if (result === 'has ended') {
            const cancelled = compile && from === 'cancelled';
            expect(refusal(go)).toEqual(
              cancelled
                ? { status: 409, error: `task ${id} was cancelled`, hint: 'Stop working on it now. A background worker ends its turn; the lead goes on with its loop.' }
                : { status: 409, error: `task ${id} has already ended (${from})`, hint: 'Nothing more to do. A background worker ends its turn; the lead goes on with its loop.' },
            );
            expect(b.record(id)!.task).toEqual(before);
          } else if (result === 'builds a compile') {
            expect(refusal(go)).toEqual({ status: 409, error: `task ${id} builds compile ${C}`, hint: `Finish it with compile done for ${C} (failed when it cannot be built); the task ends with it.` });
            expect(b.record(id)!.task).toEqual(before);
          } else {
            const { task, changed } = go();
            expect(changed).toBe(true);
            expect(task).toMatchObject({ state: to, text: 'new' });
            expect(task.updatedAt > before.updatedAt).toBe(true);
            expect(task.finishedAt).toBe(ends ? task.updatedAt : undefined);
          }
        });
      }
    }
  }
});

describe('the state table: the user and the compile', () => {
  it.each(TASK_STATES)('from %s: ends once, the text is the result', (from) => {
    for (const to of END) {
      const b = make();
      const id = inState(b, from, true);
      const open = from === 'running' || from === 'blocked';
      const before = structuredClone(b.record(id)!.task);
      expect(b.end(id, to, to === 'cancelled' ? undefined : ' built it ')).toBe(open);
      const after = b.record(id)!.task;
      if (!open) expect(after).toEqual(before);
      else {
        expect(after).toMatchObject({ state: to, finishedAt: after.updatedAt });
        expect(after.text).toBe(to === 'cancelled' ? undefined : 'built it');
      }
      expect(b.end(id, 'done', 'later')).toBe(false);
    }
  });

  it('the cancel route: 409 on an open compile task only', () => {
    const b = make();
    const id = inState(b, 'blocked', true);
    expect(refusal(() => b.assertCancellable(id))).toEqual({ status: 409, error: `task ${id} builds compile ${C}`, hint: `Cancel compile ${C} instead.` });
    b.end(id, 'done');
    b.assertCancellable(id);
    b.assertCancellable(inState(b, 'running'));
  });
});

describe('updates', () => {
  it('repeating what is already so changes nothing', () => {
    const b = make();
    const { id } = b.start({ title: 'x' });
    expect(b.update(id, { text: 'a', progress: 0.5 }).changed).toBe(true);
    expect(b.update(id, { text: ' a ', progress: 0.5 }).changed).toBe(false);
    expect(b.update(id, { text: 'a' }).changed).toBe(false);
    expect(b.update(id, { text: 'a', progress: 0.6 }).changed).toBe(true);
    expect(b.update(id, { text: 'q?', state: 'blocked' }).changed).toBe(true);
    expect(b.update(id, { text: 'q?', state: 'blocked', progress: 0.9 }).changed).toBe(false);
    expect(b.update(id, { text: 'other?', state: 'blocked' }).changed).toBe(true);
    expect(b.update(id, { text: 'other?' })).toMatchObject({ changed: true, task: { state: 'running', progress: 0.6 } });
  });

  it('a long text is cut at 2000 characters (code points) with …', () => {
    const b = make();
    const { id } = b.start({ title: 'x' });
    expect(b.update(id, { text: ` ${'🎛'.repeat(MAX_TASK_TEXT)} ` }).task.text).toBe('🎛'.repeat(MAX_TASK_TEXT));
    expect(b.update(id, { text: '🎛'.repeat(MAX_TASK_TEXT + 1) }).task.text).toBe(`${'🎛'.repeat(MAX_TASK_TEXT - 1)}…`);
    b.end(id, 'done', 'a'.repeat(5000));
    expect(b.record(id)!.task.text).toHaveLength(MAX_TASK_TEXT);
  });

  it('bad input and unknown tasks', () => {
    const b = make();
    const { id } = b.start({ title: 'x' });
    for (const text of [undefined, '', '  ', 5]) expect(refusal(() => b.update(id, { text }))).toMatchObject({ status: 400, error: '"text" must be a non-empty string' });
    expect(refusal(() => b.update(id, { text: 'a', state: 'paused' })).hint).toBe('Use one of: running, blocked, done, failed, cancelled.');
    for (const progress of [-0.1, 1.1, Number.NaN, Infinity, '0.5', true]) {
      expect(refusal(() => b.update(id, { text: 'a', progress })), String(progress)).toEqual({ status: 400, error: '"progress" must be a number between 0 and 1', hint: 'Pass progress as a fraction, e.g. 0.5.' });
    }
    for (const progress of [0, 1]) expect(b.update(id, { text: 'a', progress, state: null }).task.progress).toBe(progress);
    expect(b.update(id, { text: 'b', progress: null }).task.progress).toBe(1);
    expect(refusal(() => b.update('task-00000000', { text: 'a' }))).toMatchObject({ status: 404, error: 'unknown task "task-00000000"' });
    expect(refusal(() => b.require('__proto__')).status).toBe(404);
  });

  it('check says what update would say and changes nothing', () => {
    const b = make();
    const { id } = b.start({ title: 'x' });
    const before = b.list();
    expect(b.check(id, { text: ' a ', progress: 0.25 })).toEqual({ text: 'a', state: 'running', progress: 0.25 });
    expect(refusal(() => b.check(id, { text: '' })).status).toBe(400);
    expect(b.list()).toEqual(before);
  });
});

describe('the list', () => {
  it(`every open task and the ${MAX_ENDED_TASKS} that ended last, oldest first by start; copies`, () => {
    const b = make();
    const first = b.start({ title: 'open' }).id;
    // two at a time, ended in reverse order: "ended last" is not "started last"
    const early = b.start({ title: 'early' }).id;
    const ended: string[] = [];
    for (let i = 0; i < MAX_ENDED_TASKS; i++) {
      const { id } = b.start({ title: `t${i}` });
      b.update(id, { text: 'r', state: 'done' });
      ended.push(id);
    }
    expect(b.list().map((t) => t.id)).toEqual([first, early, ...ended]);
    b.end(early, 'cancelled'); // the 21st: the one that ended first goes, not the one that started first
    expect(b.list().map((t) => t.id)).toEqual([first, early, ...ended.slice(1)]);
    expect(refusal(() => b.require(ended[0])).status).toBe(404);
    b.list()[0].title = 'mutated';
    expect(b.list()[0].title).toBe('open');
  });
});
