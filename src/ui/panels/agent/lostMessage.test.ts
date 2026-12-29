import type { ConversationEntry } from '../../../shared/conversation';
import type { LogEntry, ServerState } from '../../../shared/types';
import { makeCompile, makeServerState } from '../../test/fixtures';
import { lostMessage } from './lostMessage';

const T = '2026-12-29T12:00:00.000Z';
const user = (id: string, patch: Partial<ConversationEntry> = {}): ConversationEntry => ({ id, from: 'user', at: T, text: id, ...patch });
const line = (id: string, source: LogEntry['source']): LogEntry => ({ id, source, level: 'info', text: id, createdAt: T });
const lost = (entries: ConversationEntry[], server: Partial<ServerState> = {}) => lostMessage(entries, makeServerState({ log: [line('s', 'server')], ...server }))?.id ?? null;

it('the last stored entry is a message of the user from an earlier run', () => {
  expect(lost([user('a'), user('b')])).toBe('b');
  expect(lost([])).toBeNull();
  expect(lost([user('a'), { id: 'n', from: 'agent', at: T, text: 'ok' }])).toBeNull();
  expect(lostMessage([user('a')], null)).toBeNull();
});

it.each<[string, Partial<ServerState>]>([
  ['it is in the log of this run', { log: [line('b', 'user')] }],
  ['the user wrote again since', { log: [line('c', 'user')] }],
  ['the log is full: it may have been in it', { log: Array.from({ length: 500 }, (_, i) => line(`l${i}`, 'server')) }],
  ['an AI is here', { agent: { connected: true, waiting: true } }],
  ['an AI was here since the restart', { agent: { connected: false, waiting: false, lastSeen: T } }],
  ['a build was requested after it', { compiles: [makeCompile('1', { requestedAt: '2026-12-29T12:01:00.000Z' })] }],
])('not when %s', (_n, server) => {
  expect(lost([user('b')], server)).toBeNull();
});

it('not for a text halugraph wrote', () => {
  expect(lost([user('b', { origin: 'problems' })])).toBeNull();
});
