import type { ConversationEntry } from '../../../shared/conversation';
import type { LogEntry, NotificationEntry } from '../../../shared/types';
import { makeDialog, makeTask } from '../../test/fixtures';
import { buildTimeline, timelineEntryIds, type StoredEntries } from './timeline';

const at = (s: number) => new Date(Date.UTC(2026, 11, 29, 10, 0, s)).toISOString();
const entry = (id: string, s: number, patch: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, from: 'user', at: at(s), text: `text ${id}`, ...patch });
const log = (id: string, s: number, patch: Partial<LogEntry> = {}): LogEntry => ({ id, level: 'info', text: `log ${id}`, source: 'user', createdAt: at(s), ...patch });
const build = (stored: Partial<StoredEntries>, opts: { log?: LogEntry[]; notes?: NotificationEntry[]; closed?: Parameters<typeof buildTimeline>[2]; tasks?: Parameters<typeof buildTimeline>[4] } = {}) =>
  buildTimeline(opts.log ?? [], opts.notes ?? [], opts.closed ?? [], [], opts.tasks ?? [], { entries: [], dialogs: [], ...stored });

describe('restored items (tracked prompts, spec §7.5)', () => {
  it('become the ordinary item kinds, sorted by time with the live ones', () => {
    const items = build(
      {
        entries: [
          entry('log-a', 1, { text: 'An octave lower' }),
          entry('n-a', 2, { from: 'agent', title: 'Done', text: 'Lower now', level: 'success' }),
          entry('dlg-a', 3, { from: 'question', title: 'Which key?', text: 'They disagree.', kind: 'ask', choices: ['C', 'D'] }),
          entry('task-a', 4, { from: 'task', title: 'Reverb', text: 'Plate', state: 'done' }),
          entry('dlg-a', 6, { from: 'answer', title: 'Which key?', text: 'minor', action: 'D' }),
          entry('task-b', 7, { from: 'task', title: 'Delay', text: '', state: 'failed' }),
        ],
      },
      { log: [log('start', 5, { source: 'server', text: 'halugraph started at …' })] },
    );
    expect(items.map((i) => i.id)).toEqual(['log:log-a', 'notification:n-a', 'log:task-a', 'log:start', 'dialog:dlg-a', 'log:task-b']);
    expect(items[0]).toMatchObject({ kind: 'log', restored: true, entry: { source: 'user', text: 'An octave lower' } });
    expect(items[1]).toMatchObject({ kind: 'notification', restored: true, entry: { title: 'Done', message: 'Lower now', level: 'success', source: 'agent' } });
    expect(items[2]).toMatchObject({ kind: 'log', restored: true, entry: { source: 'agent', text: 'Reverb: done. Plate' } });
    expect(items[3]).not.toHaveProperty('restored');
    expect(items[4]).toMatchObject({ restored: true, dialog: { title: 'Which key?', markdown: 'They disagree.', state: 'answered', actions: ['C', 'D'], answer: { action: 'D', text: 'minor' } } });
    expect(items[5]).toMatchObject({ entry: { text: 'Delay: failed.', level: 'error' } });
  });

  it('(assistants, spec §13.19) keep the assistant a line or an answer came through', () => {
    const via = { name: 'Claude' };
    const items = build({ entries: [entry('a', 1, { via }), entry('q', 2, { from: 'question', title: 'Q?' }), entry('q', 3, { from: 'answer', title: 'Q?', action: 'Yes', text: '', via }), entry('b', 4)] });
    expect(items[0]).toMatchObject({ entry: { via } });
    expect(items[1]).toMatchObject({ dialog: { answer: { action: 'Yes', via } } });
    expect((items[2] as { entry: LogEntry }).entry).not.toHaveProperty('via');
  });

  it('a question without an answer stays open; an answer without its question still shows', () => {
    const items = build({ entries: [entry('q', 1, { from: 'question', title: 'Q?' }), entry('r', 2, { from: 'answer', title: 'R?', action: 'Yes', text: '' })] });
    expect(items[0]).toMatchObject({ dialog: { state: 'open', title: 'Q?' } });
    expect(items[1]).toMatchObject({ dialog: { state: 'answered', title: 'R?', markdown: '', answer: { action: 'Yes' } } });
  });

  it('skips every id that is live: log, notification, task, open or closing dialog, dialog history', () => {
    const entries = [
      entry('l', 1),
      entry('n', 2, { from: 'agent' }),
      entry('t', 3, { from: 'task', title: 'T', state: 'done' }),
      entry('open', 4, { from: 'question', title: 'O' }),
      entry('closed', 5, { from: 'question', title: 'C' }),
      entry('closed', 6, { from: 'answer', title: 'C', action: 'Yes' }),
      entry('old', 7),
    ];
    const items = build(
      { entries, dialogs: ['open'] },
      {
        log: [log('l', 1)],
        notes: [{ id: 'n', level: 'info', message: 'x', source: 'agent', createdAt: at(2) }],
        tasks: [makeTask('t', { state: 'done', finishedAt: at(3) })],
        closed: [{ dialog: makeDialog('closed', { state: 'answered' }), closedAt: at(6) }],
      },
    );
    expect(items.filter((i) => 'restored' in i && i.restored).map((i) => i.id)).toEqual(['log:old']);
    expect(items).toHaveLength(5);
  });

  it('never count as new', () => {
    expect(timelineEntryIds(build({ entries: [entry('a', 1)] }, { log: [log('b', 2)] }))).toEqual(['log:b']);
  });
});
