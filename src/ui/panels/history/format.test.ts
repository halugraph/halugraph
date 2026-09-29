import { authorHue, commitKind, dayKey, dayLabel, groupByDay, initials, splitMessage } from './format';

const NOW = new Date(2026, 8, 28, 15, 30).getTime(); // Mon Sep 28 2026, local time

describe('splitMessage', () => {
  it.each([
    ['Save: graphs main', ['Save: graphs main', '']],
    ['Title\n\nBody line 1\nBody line 2\n', ['Title', 'Body line 1\nBody line 2']],
    ['\n\n  Leading blank\nrest', ['Leading blank', 'rest']],
    ['', ['(no message)', '']],
    ['Windows\r\nbody', ['Windows', 'body']],
  ])('%j', (msg, out) => expect(splitMessage(msg)).toEqual(out));
});

describe('dayKey / dayLabel', () => {
  it('labels today and yesterday', () => {
    expect(dayLabel(new Date(2026, 8, 28, 1, 0).toISOString(), NOW)).toBe('Today');
    expect(dayLabel(new Date(2026, 8, 27, 23, 59).toISOString(), NOW)).toBe('Yesterday');
  });

  it('labels older days with weekday and date, adding the year when different', () => {
    expect(dayLabel(new Date(2026, 8, 22, 12).toISOString(), NOW)).toMatch(/Sep.*22/);
    expect(dayLabel(new Date(2025, 0, 3, 12).toISOString(), NOW)).toMatch(/2025/);
  });

  it('handles invalid dates', () => {
    expect(dayLabel('nope', NOW)).toBe('Unknown date');
    expect(dayKey('nope')).toBe('');
  });

  it('dayKey groups by local calendar day', () => {
    expect(dayKey(new Date(2026, 8, 28, 0, 1).toISOString())).toBe(dayKey(new Date(2026, 8, 28, 23, 59).toISOString()));
    expect(dayKey(new Date(2026, 8, 28).toISOString())).not.toBe(dayKey(new Date(2026, 8, 27).toISOString()));
  });
});

describe('author helpers', () => {
  it.each([
    ['vibegraph', 'V'],
    ['Ada Lovelace', 'AL'],
    ['  grace   brewster  hopper ', 'GH'],
    ['', '?'],
    ['élodie', 'É'],
    ['😀 smile', '😀S'],
  ])('initials(%j) = %j', (a, out) => expect(initials(a)).toBe(out));

  it('authorHue is stable and in range', () => {
    expect(authorHue('vibegraph')).toBe(authorHue('vibegraph'));
    for (const a of ['a', 'b', 'vibegraph', '', 'Ada']) {
      expect(authorHue(a)).toBeGreaterThanOrEqual(0);
      expect(authorHue(a)).toBeLessThan(360);
    }
  });
});

describe('commitKind', () => {
  it.each([
    ['Save: graphs main', 'save'],
    ['vibegraph: initialize project', 'init'],
    ['Add a reverb', 'other'],
  ])('%j → %s', (msg, kind) => expect(commitKind(msg)).toBe(kind));
});

describe('groupByDay', () => {
  const c = (sha: string, date: string) => ({ sha, short: sha, message: sha, author: 'a', date });
  it('groups consecutive commits of the same local day, keeping order', () => {
    const d = (day: number, h: number) => new Date(2026, 8, day, h).toISOString();
    const groups = groupByDay([c('a', d(28, 12)), c('b', d(28, 1)), c('c', d(27, 23)), c('d', d(25, 9))]);
    expect(groups.map((g) => [g.key, g.commits.map((x) => x.sha)])).toEqual([
      ['2026-09-28', ['a', 'b']],
      ['2026-09-27', ['c']],
      ['2026-09-25', ['d']],
    ]);
  });

  it('keeps unknown dates together and never merges non-adjacent days', () => {
    const groups = groupByDay([c('a', 'bad'), c('b', 'worse'), c('c', new Date(2026, 8, 28).toISOString()), c('d', 'bad')]);
    expect(groups.map((g) => g.commits.length)).toEqual([2, 1, 1]);
    expect(groupByDay([])).toEqual([]);
  });
});
