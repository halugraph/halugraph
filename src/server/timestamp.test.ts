import { compareCompileIds, compileId, formatTimestamp, isCompileId } from './timestamp';

describe('formatTimestamp', () => {
  it('formats local time as YYYYMMDD-HHMMSS with zero padding', () => {
    expect(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405');
    expect(formatTimestamp(new Date(2026, 11, 31, 23, 59, 59, 999))).toBe('20261231-235959');
  });

  it('pads years below 1000', () => {
    const d = new Date(2026, 5, 6, 7, 8, 9);
    d.setFullYear(987);
    expect(formatTimestamp(d)).toBe('09870606-070809');
  });

  it('rejects invalid dates', () => {
    expect(() => formatTimestamp(new Date(Number.NaN))).toThrow(/invalid date/);
  });
});

describe('compileId', () => {
  const date = new Date(2026, 8, 28, 18, 0, 7);

  it('returns the plain timestamp when free', () => {
    expect(compileId(date, () => false)).toBe('20260928-180007');
  });

  it('appends -2, -3 … on collision', () => {
    const taken = new Set(['20260928-180007']);
    expect(compileId(date, (id) => taken.has(id))).toBe('20260928-180007-2');
    taken.add('20260928-180007-2');
    taken.add('20260928-180007-3');
    expect(compileId(date, (id) => taken.has(id))).toBe('20260928-180007-4');
  });

  it('asks about candidates in order', () => {
    const asked: string[] = [];
    compileId(date, (id) => {
      asked.push(id);
      return asked.length < 3;
    });
    expect(asked).toEqual(['20260928-180007', '20260928-180007-2', '20260928-180007-3']);
  });
});

describe('isCompileId', () => {
  it.each([
    ['20260928-180007', true],
    ['20260928-180007-2', true],
    ['20260928-180007-123', true],
    ['20260928-180007-1', false],
    ['20260928-180007-02', false],
    ['20260928-18000', false],
    ['../20260928-180007', false],
    ['20260928-180007/..', false],
    ['latest', false],
    ['build', false],
    ['', false],
  ])('%j → %s', (id, ok) => {
    expect(isCompileId(id)).toBe(ok);
  });
});

describe('compareCompileIds', () => {
  it('orders by time then numerically by suffix', () => {
    const ids = ['20260928-180007-10', '20260928-180007', '20260101-000000', '20260928-180007-2', '20261001-000000'];
    expect([...ids].sort(compareCompileIds)).toEqual([
      '20260101-000000',
      '20260928-180007',
      '20260928-180007-2',
      '20260928-180007-10',
      '20261001-000000',
    ]);
  });
});
