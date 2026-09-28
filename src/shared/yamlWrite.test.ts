import { Scalar } from 'yaml';
import { extraEntries, int, map, plain, render, seq, str } from './yamlWrite';

describe('str', () => {
  it('uses block literals for multi-line text', () => {
    expect(str('a\nb').type).toBe(Scalar.BLOCK_LITERAL);
  });

  it('falls back to double quotes when a block scalar cannot represent the text', () => {
    expect(str('a\r\nb').type).toBe(Scalar.QUOTE_DOUBLE);
    expect(str('a\n \nb').type).toBe(Scalar.QUOTE_DOUBLE);
    expect(str('ctl\u0001\nx').type).toBe(Scalar.QUOTE_DOUBLE);
  });

  it.each(['', 'yes', 'No', 'on', 'OFF', 'y', 'n', 'true', 'null', '~', '12', '-1.5', '0x1F', '0o17', '1_000', '12:30', '.inf', '.NaN', '2026-01-01', '<<', '='])(
    'double-quotes the ambiguous value %j',
    (s) => {
      expect(str(s).type).toBe(Scalar.QUOTE_DOUBLE);
    },
  );

  it.each(['hello', 'ui/slider', '0.1.0', 'yes please', 'n1', '1st'])('leaves %j to the library (plain when safe)', (s) => {
    expect(str(s).type).toBeUndefined();
  });
});

describe('int', () => {
  it('rounds and normalizes -0', () => {
    expect(int(1.5).value).toBe(2);
    expect(Object.is(int(-0.2).value, 0)).toBe(true);
  });
});

describe('map / seq / plain / extraEntries / render', () => {
  it('writes known keys plain and unknown keys quoted when needed', () => {
    const text = render(map([['y', int(1)], [str('yes'), str('x')]]));
    expect(text).toBe('y: 1\n"yes": x\n');
  });

  it('skips undefined entries', () => {
    expect(render(map([['a', undefined], ['b', str('x')]]))).toBe('b: x\n');
  });

  it('renders flow maps and empty sequences', () => {
    expect(render(map([['p', map([['x', int(1)]], true)], ['l', seq([])]]))).toBe('p: { x: 1 }\nl: []\n');
  });

  it('converts plain data, dropping unsupported values', () => {
    expect(render(map([['v', plain({ a: [1, true, null, 'yes'], b: undefined, c: () => 1, d: 10n })]]))).toBe(
      'v:\n  a:\n    - 1\n    - true\n    - null\n    - "yes"\n  c: null\n  d: 10\n',
    );
  });

  it('extraEntries skips known and undefined keys', () => {
    expect(extraEntries({ a: 1, known: 2, u: undefined }, ['known']).map(([k]) => k.value)).toEqual(['a']);
    expect(extraEntries(undefined, [])).toEqual([]);
  });

  it('prepends a comment line', () => {
    expect(render(map([['a', int(1)]]), 'hello')).toBe('# hello\na: 1\n');
  });
});
