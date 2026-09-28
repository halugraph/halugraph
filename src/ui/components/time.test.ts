import { timeAgo } from './time';

describe('timeAgo', () => {
  const now = Date.parse('2026-09-28T12:00:00Z');
  it.each([
    ['2026-09-28T11:59:50Z', 'just now'],
    ['2026-09-28T12:00:30Z', 'just now'],
    ['2026-09-28T11:55:00Z', '5 min ago'],
    ['2026-09-28T09:00:00Z', '3 h ago'],
    ['2026-09-26T12:00:00Z', '2 d ago'],
    ['not a date', ''],
  ])('%s → %s', (iso, expected) => {
    expect(timeAgo(iso, now)).toBe(expected);
  });
  it('falls back to a date for old entries', () => {
    expect(timeAgo('2026-01-01T00:00:00Z', now)).not.toMatch(/ago/);
  });
});
