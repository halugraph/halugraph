import { formatClock, formatDuration } from './duration';

describe('formatDuration (one formatter for the Inspector, canvas chips, viewer, recorder take)', () => {
  it.each([
    [0.8, '0.8 s'],
    [0.25, '0.3 s'],
    [0.94, '0.9 s'],
    [0.01, '0.1 s'],
    [0.95, '0:01'],
    [1, '0:01'],
    [5, '0:05'],
    [7.4, '0:07'],
    [7.6, '0:08'],
    [59.6, '1:00'],
    [62, '1:02'],
    [720, '12:00'],
    [3599.6, '1:00:00'],
    [3723, '1:02:03'],
    [36000, '10:00:00'],
    [0, '0:00'],
  ])('%s s → %j', (sec, out) => expect(formatDuration(sec)).toBe(out));

  it.each([[-1], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])('%s → "—"', (sec) => expect(formatDuration(sec)).toBe('—'));
});

describe('formatClock (a running counter: whole seconds, rounded down)', () => {
  it.each([
    [0, '0:00'],
    [0.8, '0:00'],
    [1.99, '0:01'],
    [65, '1:05'],
    [3723.9, '1:02:03'],
    [-1, '0:00'],
    [Number.NaN, '0:00'],
  ])('%s → %j', (sec, out) => expect(formatClock(sec)).toBe(out));
});
