import type { DialogEntry, LogEntry, NotificationEntry } from '../../../shared/types';
import { makeDialog } from '../../test/fixtures';
import { buildTimeline, countNewEntries, quickPrompts, type ClosedDialog } from './timeline';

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
  it('never asks the agent to compile (the agent manual forbids starting compiles; the user presses Compile)', () => {
    for (const p of quickPrompts({ activeGraph: 'synth', main: 'main' })) {
      // "compile" only ever as the user's own action ("before I compile")
      expect(`${p.label} ${p.text}`.replace(/\bI compile\b/g, ''), p.label).not.toMatch(/compil/i);
    }
    const check = quickPrompts({ activeGraph: 'synth', main: 'app' })[0];
    expect(check.text).toMatch(/before I compile/);
    expect(check.text).toContain('`app`');
    expect(check.text).toMatch(/don't change any files/i);
  });

  it('names the active graph, else the main graph', () => {
    const p = quickPrompts({ activeGraph: 'synth', main: 'main' });
    expect(p.map((x) => x.label)).toEqual(['Check before I compile', 'Explain this graph', 'Suggest improvements']);
    expect(p[0].text).toContain('`main`');
    expect(p[1].text).toContain('`synth`');
    expect(p[2].text).toContain('`synth`');
    expect(quickPrompts({ activeGraph: null, main: 'app' })[1].text).toContain('`app`');
    expect(quickPrompts({ activeGraph: null, main: undefined })[1].text).toContain('`main`');
  });
});
