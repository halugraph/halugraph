import type { CompileRecord, DialogEntry, LogEntry, NotificationEntry } from '../../../shared/types';
import { makeCompile, makeDialog, makeTask } from '../../test/fixtures';
import { buildTimeline, chatItems, countNewEntries, quickPrompts, timelineEntryIds, type ClosedDialog, type TimelineItem } from './timeline';

const at = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();
const log = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `log ${id}`, source: 'agent', createdAt: at(s), ...patch });
const note = (id: string, s: number, patch: Partial<NotificationEntry> = {}): NotificationEntry => ({
  id,
  level: 'info',
  message: `note ${id}`,
  source: 'agent',
  createdAt: at(s),
  ...patch,
});
const closed = (id: string, s: number, patch: Partial<DialogEntry> = {}): ClosedDialog => ({
  dialog: makeDialog(id, { state: 'answered', answer: { action: 'Yes', answeredAt: at(s) }, ...patch }),
  closedAt: at(s),
});

describe('buildTimeline', () => {
  it('merges log, notifications and closed dialogs oldest first', () => {
    const items = buildTimeline([log('l1', 1), log('l2', 5)], [note('n1', 3)], [closed('d1', 4)]);
    expect(items.map((i) => i.id)).toEqual(['log:l1', 'notification:n1', 'dialog:d1', 'log:l2']);
    expect(items.map((i) => i.kind)).toEqual(['log', 'notification', 'dialog', 'log']);
  });

  it('keeps the input order for equal times (stable)', () => {
    const items = buildTimeline([log('a', 1), log('b', 1), log('c', 1)], [], []);
    expect(items.map((i) => i.id)).toEqual(['log:a', 'log:b', 'log:c']);
  });

  it('drops a server log line that repeats a notification (build ready / failed)', () => {
    const items = buildTimeline(
      [log('l1', 10, { source: 'server', text: 'Build 20260928-120000 ready — a tiny app' }), log('l2', 11, { source: 'agent', text: 'Build 20260928-120000 ready — a tiny app' })],
      [note('n1', 10, { source: 'server', level: 'success', message: 'Build 20260928-120000 ready — a tiny app' })],
      [],
    );
    expect(items.map((i) => i.id)).toEqual(['notification:n1', 'log:l2']);
  });

  it('keeps a repeated server line when it is far from the notification', () => {
    const items = buildTimeline([log('l1', 50, { source: 'server', text: 'same' })], [note('n1', 1, { source: 'server', message: 'same' })], []);
    expect(items).toHaveLength(2);
  });

  it('puts entries with malformed timestamps first instead of dropping them', () => {
    const items = buildTimeline([log('ok', 5), log('bad', 0, { createdAt: 'yesterday' })], [], []);
    expect(items.map((i) => i.id)).toEqual(['log:bad', 'log:ok']);
  });

  it('empty', () => {
    expect(buildTimeline([], [], [])).toEqual([]);
  });
});

describe('buildTimeline — compile cards (compile updates, spec §6.4 / §7.5)', () => {
  const C1 = '20260928-120000';
  const C2 = '20260928-120100';
  const rec = (id: string, state: CompileRecord['state'], patch: Partial<CompileRecord> = {}): CompileRecord =>
    makeCompile(id, { graph: 'synth', state, requestedAt: at(1), ...(state !== 'queued' ? { startedAt: at(2) } : {}), ...patch });
  const upd = (id: string, s: number, compileId: string, patch: Partial<LogEntry> = {}) => log(id, s, { compileId, text: `update ${id}`, ...patch });
  const srv = (id: string, s: number, compileId: string | undefined, text: string, patch: Partial<LogEntry> = {}) =>
    log(id, s, { source: 'server', text, ...(compileId ? { compileId } : {}), ...patch });
  const card = (items: TimelineItem[], id: string) => {
    const it = items.find((i) => i.kind === 'compile' && i.compileId === id);
    if (!it || it.kind !== 'compile') throw new Error(`no card ${id}: ${items.map((i) => i.id).join(', ')}`);
    return it;
  };

  it('groups the lines of one compile (agent and server) into one card, oldest first; untagged lines stay as they are', () => {
    const items = buildTimeline(
      [log('a', 1), srv('r', 2, C1, `Compile ${C1} of synth requested`), upd('u1', 3, C1), log('b', 4), upd('u2', 5, C1)],
      [],
      [],
      [rec(C1, 'running')],
    );
    expect(items.map((i) => i.id)).toEqual(['log:a', 'log:b', `compile:${C1}`]);
    const c = card(items, C1);
    expect(c.entries.map((e) => e.id)).toEqual(['r', 'u1', 'u2']);
    expect(c.record?.id).toBe(C1);
    expect(c.live).toBe(true);
  });

  it('two compiles make two cards; user lines are never grouped (even with a compileId)', () => {
    const items = buildTimeline(
      [upd('u1', 1, C1), log('m', 2, { source: 'user', text: 'make it red', compileId: C1 }), upd('u2', 3, C2)],
      [],
      [],
      [rec(C1, 'succeeded', { finishedAt: at(1) }), rec(C2, 'succeeded', { finishedAt: at(4) })],
    );
    expect(items.map((i) => i.id)).toEqual([`compile:${C1}`, 'log:m', `compile:${C2}`]);
    expect(items[1].kind).toBe('log');
  });

  it('a card without a record (the compile was deleted) still groups; record is undefined', () => {
    const items = buildTimeline([upd('u1', 1, C1), upd('u2', 3, C1)], [], [], []);
    const c = card(items, C1);
    expect(c.record).toBeUndefined();
    expect(c.live).toBe(false);
    expect(c.at).toBe(Date.parse(at(3))); // anchored at its newest line
  });

  it('entries whose first lines were evicted (the 500 cap) still group', () => {
    // "requested" and the first updates fell out of the log: only later updates remain
    const items = buildTimeline([upd('u7', 40, C1), upd('u8', 41, C1)], [], [], [rec(C1, 'running')]);
    expect(card(items, C1).entries.map((e) => e.id)).toEqual(['u7', 'u8']);
  });

  describe('the live slot (D1)', () => {
    it('a running card comes after every other item, also after items newer than its first line', () => {
      const items = buildTimeline(
        [srv('r', 1, C1, `Compile ${C1} of synth requested`), upd('u1', 2, C1), log('later', 9, { text: 'a later agent line' })],
        [note('n1', 8)],
        [closed('d1', 7)],
        [rec(C1, 'running')],
      );
      expect(items.map((i) => i.id)).toEqual(['dialog:d1', 'notification:n1', 'log:later', `compile:${C1}`]);
    });

    it('no agent at request → "Agent connected" line → updates: the card stays last', () => {
      const items = buildTimeline(
        [srv('r', 1, C1, `Compile ${C1} of synth requested`), srv('hello', 30, undefined, 'Agent connected: Claude'), upd('u1', 31, C1), upd('u2', 40, C1)],
        [note('noagent', 1, { source: 'server', level: 'warning', message: 'No agent connected' })],
        [],
        [rec(C1, 'running', { startedAt: at(31) })],
      );
      expect(items.map((i) => i.id)).toEqual(['notification:noagent', 'log:hello', `compile:${C1}`]);
    });

    it('a user message during a compile renders above the live card', () => {
      const items = buildTimeline(
        [srv('r', 1, C1, `Compile ${C1} of synth requested`), upd('u1', 2, C1), log('m', 3, { source: 'user', text: 'make it red' }), upd('u2', 4, C1)],
        [],
        [],
        [rec(C1, 'running')],
      );
      expect(items.map((i) => i.id)).toEqual(['log:m', `compile:${C1}`]);
    });

    it('two live cards: the queued ones first (oldest first), the running one last', () => {
      const C3 = '20260928-120200';
      const items = buildTimeline(
        [upd('a1', 1, C1), srv('r3', 5, C3, `Compile ${C3} of synth requested`), srv('r2', 3, C2, `Compile ${C2} of synth requested`), upd('a2', 6, C1)],
        [],
        [],
        [rec(C3, 'queued', { requestedAt: at(5) }), rec(C2, 'queued', { requestedAt: at(3) }), rec(C1, 'running')],
      );
      expect(items.map((i) => i.id)).toEqual([`compile:${C2}`, `compile:${C3}`, `compile:${C1}`]);
      expect(items.every((i) => i.kind === 'compile' && i.live)).toBe(true);
    });

    it('without the 4th parameter nothing is live (the old call sites)', () => {
      const items = buildTimeline([upd('u1', 1, C1), log('b', 2)], [], []);
      expect(items.map((i) => i.id)).toEqual([`compile:${C1}`, 'log:b']);
      expect(card(items, C1).live).toBe(false);
    });
  });

  describe('the settled anchor', () => {
    it("a settled card sits at its record's finishedAt; a later tagged line does not move it", () => {
      const done = rec(C1, 'succeeded', { finishedAt: at(10), summary: 'ok' });
      const before = buildTimeline([upd('u1', 2, C1), log('m', 5, { source: 'user', text: 'hi' }), srv('done', 10, C1, `Build ${C1} ready — ok`), log('x', 12)], [], [], [done]);
      expect(before.map((i) => i.id)).toEqual(['log:m', `compile:${C1}`, 'log:x']);
      expect(card(before, C1).at).toBe(Date.parse(at(10)));
      // a tagged line after done (an older server tied the agent's lines until its next wait)
      const after = buildTimeline([upd('u1', 2, C1), log('m', 5, { source: 'user', text: 'hi' }), srv('done', 10, C1, `Build ${C1} ready — ok`), log('x', 12), upd('u9', 13, C1)], [], [], [done]);
      expect(after.map((i) => i.id)).toEqual(['log:m', `compile:${C1}`, 'log:x']);
      expect(card(after, C1).entries.map((e) => e.id)).toEqual(['u1', 'done', 'u9']);
    });

    it('a record without finishedAt falls back to the newest line', () => {
      const items = buildTimeline([upd('u1', 2, C1), log('x', 4), upd('u2', 6, C1)], [], [], [rec(C1, 'failed')]);
      expect(items.map((i) => i.id)).toEqual(['log:x', `compile:${C1}`]);
    });

    it('is stable for equal times', () => {
      const items = buildTimeline([log('a', 5), upd('u1', 2, C1), log('b', 5)], [], [], [rec(C1, 'cancelled', { finishedAt: at(5) })]);
      expect(items.map((i) => i.id)).toEqual(['log:a', 'log:b', `compile:${C1}`]);
    });

    it('a card that ends where it was: the order of the other items does not change', () => {
      const lines = [srv('r', 1, C1, `Compile ${C1} of synth requested`), log('m', 3, { source: 'user', text: 'hi' }), upd('u1', 4, C1)];
      const live = buildTimeline(lines, [], [], [rec(C1, 'running')]);
      const ended = buildTimeline([...lines, srv('done', 9, C1, `Build ${C1} ready`)], [note('n', 9, { source: 'server', level: 'success', message: `Build ${C1} ready` })], [], [
        rec(C1, 'succeeded', { finishedAt: at(9) }),
      ]);
      expect(ended.map((i) => i.id)).toEqual(live.map((i) => i.id));
    });
  });

  describe('the done fold', () => {
    it("drops the notification that repeats a compile-tagged server line (the card's done line); untagged lines keep the old de-dupe", () => {
      const items = buildTimeline(
        [upd('u1', 2, C1), srv('done', 10, C1, `Build ${C1} ready — a tiny app`), srv('other', 20, undefined, 'Build x ready')],
        [
          note('n1', 10, { source: 'server', level: 'success', message: `Build ${C1} ready — a tiny app` }),
          note('n2', 20, { source: 'server', level: 'success', message: 'Build x ready' }),
        ],
        [],
        [rec(C1, 'succeeded', { finishedAt: at(10) })],
      );
      expect(items.map((i) => i.id)).toEqual([`compile:${C1}`, 'notification:n2']);
      const c = card(items, C1);
      expect(c.doneId).toBe('done');
      expect(c.entries.map((e) => e.id)).toEqual(['u1', 'done']);
    });

    it('keeps a notification far (> 5 s) from the tagged line', () => {
      const items = buildTimeline([srv('done', 50, C1, 'same')], [note('n1', 1, { source: 'server', message: 'same' })], [], [rec(C1, 'succeeded', { finishedAt: at(50) })]);
      expect(items.map((i) => i.id)).toEqual(['notification:n1', `compile:${C1}`]);
    });

    it("the done line is found by its text when the notification is gone (only 50 are kept)", () => {
      const items = buildTimeline([upd('u1', 2, C1), srv('done', 10, C1, `Build ${C1} failed: npm exploded`, { level: 'error' })], [], [], [rec(C1, 'failed', { finishedAt: at(10) })]);
      expect(card(items, C1).doneId).toBe('done');
    });

    it('a requested or cancelled line is never the done line', () => {
      const items = buildTimeline(
        [srv('r', 1, C1, `Compile ${C1} of synth requested`), srv('c', 3, C1, `Compile ${C1} cancelled by the user`)],
        [],
        [],
        [rec(C1, 'cancelled', { finishedAt: at(3) })],
      );
      expect(card(items, C1).doneId).toBeUndefined();
    });
  });
});

describe('buildTimeline — change cards (graphs by default, spec §7.5)', () => {
  const change = { id: 'gc1', at: at(1), summary: 'Added an echo', changes: [] };

  it('a line with a changeId is a card while the server lists the change, and also in the plain chat', () => {
    const lines = [log('a', 1, { source: 'server', changeId: 'gc1' }), log('b', 2, { source: 'server', changeId: 'forgotten' })];
    const items = buildTimeline(lines, [], [], [], [], undefined, [change]);
    expect(items).toMatchObject([{ kind: 'change', id: 'change:gc1', change }, { kind: 'log', id: 'log:b' }]);
    expect(chatItems(items)).toEqual(items);
    expect(timelineEntryIds(items)).toEqual(['change:gc1', 'log:b']);
  });
});

describe('timelineEntryIds ("N new", stick-to-bottom)', () => {
  const C1 = '20260928-120000';
  const upd = (id: string, s: number) => log(id, s, { compileId: C1 });
  const running = makeCompile(C1, { state: 'running', startedAt: at(1) });
  const succeeded = makeCompile(C1, { state: 'succeeded', startedAt: at(1), finishedAt: at(5) });

  it('lists the item ids plus the entry ids of live cards', () => {
    const items = buildTimeline([log('a', 0), upd('u1', 1), upd('u2', 2)], [], [], [running]);
    expect(timelineEntryIds(items)).toEqual(['log:a', `compile:${C1}`, `compile:${C1}/u1`, `compile:${C1}/u2`]);
  });

  it('a new update in a live card is new; a line added to a settled card is not', () => {
    const live1 = timelineEntryIds(buildTimeline([upd('u1', 1)], [], [], [running]));
    const live2 = timelineEntryIds(buildTimeline([upd('u1', 1), upd('u2', 2)], [], [], [running]));
    expect(countNewEntries(live1, live2)).toBe(1);
    const settled1 = timelineEntryIds(buildTimeline([upd('u1', 1), upd('u2', 2)], [], [], [succeeded]));
    const settled2 = timelineEntryIds(buildTimeline([upd('u1', 1), upd('u2', 2), upd('u3', 6)], [], [], [succeeded]));
    expect(countNewEntries(settled1, settled2)).toBe(0);
  });

  it('settling keeps the card id: the end of a compile is not "new"', () => {
    const live = timelineEntryIds(buildTimeline([upd('u1', 1)], [], [], [running]));
    const ended = timelineEntryIds(buildTimeline([upd('u1', 1), log('done', 5, { source: 'server', compileId: C1, text: `Build ${C1} ready` })], [], [], [succeeded]));
    expect(countNewEntries(live, ended)).toBe(0);
  });
});

describe('countNewEntries', () => {
  it('counts ids that were not there before', () => {
    expect(countNewEntries(['a', 'b'], ['a', 'b', 'c'])).toBe(1);
    expect(countNewEntries([], ['a', 'b'])).toBe(2);
    expect(countNewEntries(['a'], [])).toBe(0);
    expect(countNewEntries(['a', 'b'], ['a', 'b'])).toBe(0);
  });

  it('at the server cap: oldest out, newest in → 1 new although the length is the same', () => {
    expect(countNewEntries(['a', 'b', 'c'], ['b', 'c', 'd'])).toBe(1);
    expect(countNewEntries(['a', 'b', 'c'], ['c', 'd', 'e'])).toBe(2);
  });

  it('entries only dropping out are not new', () => {
    expect(countNewEntries(['a', 'b', 'c'], ['b', 'c'])).toBe(0);
  });

  it('a pending message replaced by its logged echo counts once', () => {
    expect(countNewEntries(['log:1', 'pending-1'], ['log:1', 'log:2'])).toBe(1);
  });
});

describe('quickPrompts', () => {
  it('never asks the agent to compile (a quick prompt never leads to an agent compile, spec §5.6; the user presses Compile)', () => {
    for (const p of quickPrompts({ activeGraph: 'synth', main: 'main' })) {
      // "compile" only ever as the user's own action ("before I compile")
      expect(`${p.label} ${p.text}`.replace(/\bI compile\b/g, ''), p.label).not.toMatch(/compil/i);
    }
    const check = quickPrompts({ activeGraph: 'synth', main: 'app' })[1];
    expect(check.text).toMatch(/before I compile/);
    expect(check.text).toContain('`app`');
    expect(check.text).toMatch(/don't change any files/i);
  });

  it('names the active graph, else the main graph', () => {
    const p = quickPrompts({ activeGraph: 'synth', main: 'main' });
    expect(p.map((x) => x.label)).toEqual(['Plan it with me', 'Check before I compile', 'Explain this graph', 'Suggest improvements']);
    expect(p[0].text).toMatch(/draw what we decide as graphs and subgraphs/);
    expect(p[1].text).toContain('`main`');
    expect(p[2].text).toContain('`synth`');
    expect(p[3].text).toContain('`synth`');
    expect(quickPrompts({ activeGraph: null, main: 'app' })[2].text).toContain('`app`');
    expect(quickPrompts({ activeGraph: null, main: undefined })[2].text).toContain('`main`');
  });
});

describe('buildTimeline — background tasks (spec §6.6 / §7.5)', () => {
  const C = '20260928-120000';
  const line = (id: string, s: number, taskId: string, patch: Partial<LogEntry> = {}) => log(id, s, { taskId, ...patch });
  const ids = (items: TimelineItem[]) => items.map((i) => i.id);

  it('no tasks (an older server) or an empty list: the same items as before', () => {
    const lines = [log('a', 1), line('b', 2, 'gone')];
    const before = buildTimeline(lines, [note('n', 3)], [], []);
    expect(ids(before)).toEqual(['log:a', 'log:b', 'notification:n']);
    expect(buildTimeline(lines, [note('n', 3)], [], [], [])).toEqual(before);
  });

  it('order: ordinary and ended items, then open tasks by their start, then live compile cards', () => {
    const items = buildTimeline(
      [log('c', 1, { compileId: C, source: 'server' }), line('u', 2, 'late'), log('new', 50)],
      [],
      [],
      [makeCompile(C, { state: 'running', startedAt: at(1) })],
      [
        makeTask('late', { startedAt: at(20), updatedAt: at(20) }),
        makeTask('early', { startedAt: at(10), updatedAt: at(40), state: 'blocked', text: 'Which one?' }),
        makeTask('ended', { startedAt: at(1), updatedAt: at(30), finishedAt: at(30), state: 'done' }),
      ],
    );
    expect(ids(items)).toEqual(['task:ended', 'log:new', 'task:early', 'task:late', `compile:${C}`]);
  });

  it('a task’s own lines go into its card; an ended card sits at its end, after items of the same time', () => {
    const items = buildTimeline(
      [line('u1', 1, 't'), log('x', 5), line('u2', 6, 't'), log('same', 9), log('after', 12)],
      [],
      [],
      [],
      [makeTask('t', { startedAt: at(0), updatedAt: at(9), finishedAt: at(9), state: 'failed', text: 'no' })],
    );
    expect(ids(items)).toEqual(['log:x', 'log:same', 'task:t', 'log:after']);
    const card = items[2];
    expect(card.kind === 'task' && card.entries.map((e) => e.id)).toEqual(['u1', 'u2']);
  });

  it('lines of a task the server dropped are ordinary lines, and so is a user line', () => {
    const items = buildTimeline([line('old', 1, 'dropped'), line('mine', 2, 't', { source: 'user' })], [], [], [], [makeTask('t')]);
    expect(ids(items)).toEqual(['log:old', 'log:mine', 'task:t']);
  });

  it('a task with a compile gets no second card: its lines are the compile card’s, which carries the open task', () => {
    const lines = [line('u', 2, 't', { compileId: C })];
    const open = makeTask('t', { compileId: C });
    const [card, ...rest] = buildTimeline(lines, [], [], [makeCompile(C, { state: 'running', startedAt: at(1) })], [open]);
    expect(rest).toEqual([]);
    expect(card.kind === 'compile' && card.task).toEqual(open);
    const [ended] = buildTimeline(lines, [], [], [makeCompile(C, { state: 'succeeded', finishedAt: at(3) })], [makeTask('t', { compileId: C, state: 'done', finishedAt: at(3) })]);
    expect(ended.kind === 'compile' && ended.task).toBeUndefined();
    // the compile was deleted: still no task card
    expect(ids(buildTimeline(lines, [], [], [], [makeTask('t', { compileId: C, state: 'cancelled', finishedAt: at(3) })]))).toEqual([`compile:${C}`]);
  });

  it('a new line of an open card is new; one of an ended card is not', () => {
    const lines = [line('u', 2, 't')];
    expect(timelineEntryIds(buildTimeline(lines, [], [], [], [makeTask('t')]))).toEqual(['task:t', 'task:t/u']);
    expect(timelineEntryIds(buildTimeline(lines, [], [], [], [makeTask('t', { state: 'done', finishedAt: at(3) })]))).toEqual(['task:t']);
  });
});
