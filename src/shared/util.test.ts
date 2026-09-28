import { compareStrings, deepEqual, getOwn } from './util';

describe('deepEqual', () => {
  it.each([
    [1, 1],
    ['a', 'a'],
    [null, null],
    [Number.NaN, Number.NaN],
    [[], []],
    [{}, {}],
    [{ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }],
    [{ a: 1, b: undefined }, { a: 1 }],
    [{ b: 2, a: 1 }, { a: 1, b: 2 }],
  ])('equal: %j %j', (a, b) => {
    expect(deepEqual(a, b)).toBe(true);
    expect(deepEqual(b, a)).toBe(true);
  });

  it.each([
    [1, 2],
    [1, '1'],
    [null, undefined],
    [null, {}],
    [[], {}],
    [[1], [1, 2]],
    [{ a: 1 }, { a: 2 }],
    [{ a: 1 }, { b: 1 }],
    [{ a: undefined }, { b: 1 }],
    [{ a: [1] }, { a: [2] }],
    [0, Number.NaN],
  ])('different: %j %j', (a, b) => {
    expect(deepEqual(a, b)).toBe(false);
    expect(deepEqual(b, a)).toBe(false);
  });

  it('does not treat prototype properties as own keys', () => {
    expect(deepEqual({}, { constructor: Object })).toBe(false);
  });
});

describe('getOwn', () => {
  it('reads own properties only', () => {
    const r: Record<string, number> = { a: 1 };
    expect(getOwn(r, 'a')).toBe(1);
    expect(getOwn(r, 'b')).toBeUndefined();
    expect(getOwn(r, 'constructor')).toBeUndefined();
    expect(getOwn(r, '__proto__')).toBeUndefined();
    expect(getOwn(undefined, 'a')).toBeUndefined();
  });
});

describe('compareStrings', () => {
  it('orders by code unit, locale-independently', () => {
    expect(['b', 'a', 'B', 'ä', ''].sort(compareStrings)).toEqual(['', 'B', 'a', 'b', 'ä']);
    expect(compareStrings('x', 'x')).toBe(0);
  });
});
