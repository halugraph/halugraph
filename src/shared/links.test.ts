import { formatLink, parseLink, resolvePortIndex } from './links';
import type { Port } from './types';

const ports = (...names: string[]): Port[] => names.map((name) => ({ name, connection: [] }));

describe('parseLink', () => {
  it('parses node.port', () => {
    expect(parseLink('osc1.frequency')).toEqual({ node: 'osc1', port: { kind: 'name', name: 'frequency' } });
  });

  it('parses #index selectors', () => {
    expect(parseLink('osc1.#0')).toEqual({ node: 'osc1', port: { kind: 'index', index: 0 } });
    expect(parseLink('osc1.#12')).toEqual({ node: 'osc1', port: { kind: 'index', index: 12 } });
    expect(parseLink('osc1.#007')).toEqual({ node: 'osc1', port: { kind: 'index', index: 7 } });
  });

  it('treats non-numeric #selectors as names', () => {
    expect(parseLink('n.#abc')).toEqual({ node: 'n', port: { kind: 'name', name: '#abc' } });
    expect(parseLink('n.#')).toEqual({ node: 'n', port: { kind: 'name', name: '#' } });
    expect(parseLink('n.#-1')).toEqual({ node: 'n', port: { kind: 'name', name: '#-1' } });
    expect(parseLink('n.#1a')).toEqual({ node: 'n', port: { kind: 'name', name: '#1a' } });
    expect(parseLink('n.#1.5')).toEqual({ node: 'n', port: { kind: 'name', name: '#1.5' } });
  });

  it('treats absurdly large indices as names (not unsafe integers)', () => {
    expect(parseLink('n.#99999999999999999999')).toEqual({
      node: 'n',
      port: { kind: 'name', name: '#99999999999999999999' },
    });
  });

  it('splits at the FIRST dot: port names may contain dots', () => {
    expect(parseLink('a.b.c')).toEqual({ node: 'a', port: { kind: 'name', name: 'b.c' } });
    expect(parseLink('a..b')).toEqual({ node: 'a', port: { kind: 'name', name: '.b' } });
    expect(parseLink('a.v1.2.3')).toEqual({ node: 'a', port: { kind: 'name', name: 'v1.2.3' } });
  });

  it('trims whitespace around the link', () => {
    expect(parseLink('  osc1.freq  ')).toEqual({ node: 'osc1', port: { kind: 'name', name: 'freq' } });
    expect(parseLink('\tosc1.#3\n')).toEqual({ node: 'osc1', port: { kind: 'index', index: 3 } });
  });

  it('keeps inner whitespace in port names', () => {
    expect(parseLink('n.my port')).toEqual({ node: 'n', port: { kind: 'name', name: 'my port' } });
    expect(parseLink('n. lead')).toEqual({ node: 'n', port: { kind: 'name', name: ' lead' } });
  });

  it('accepts unicode port names', () => {
    expect(parseLink('n.fréquence')).toEqual({ node: 'n', port: { kind: 'name', name: 'fréquence' } });
    expect(parseLink('n.🎉')).toEqual({ node: 'n', port: { kind: 'name', name: '🎉' } });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'whitespace'],
    ['osc1', 'no dot'],
    ['.freq', 'empty node'],
    ['osc1.', 'empty port'],
    ['osc1.   ', 'whitespace port (trimmed away)'],
    ['1osc.freq', 'node id starts with digit'],
    ['my node.freq', 'space in node id'],
    ['ü.freq', 'unicode node id'],
    ['a/b.freq', 'slash in node id'],
    ['osc1 .freq', 'space before dot'],
    ['#0.x', 'hash node'],
  ])('rejects %j (%s)', (input) => {
    expect(parseLink(input)).toBeNull();
  });

  it('rejects non-strings defensively', () => {
    expect(parseLink(undefined as unknown as string)).toBeNull();
    expect(parseLink(5 as unknown as string)).toBeNull();
  });
});

describe('formatLink', () => {
  it('uses the port name when it is non-empty', () => {
    expect(formatLink('osc1', ports('frequency', 'type'), 1)).toBe('osc1.type');
  });

  it('uses #index for unnamed ports', () => {
    expect(formatLink('n', ports('a', '', 'c'), 1)).toBe('n.#1');
    expect(formatLink('n', ports(''), 0)).toBe('n.#0');
  });

  it('uses #index when the index is out of range', () => {
    expect(formatLink('n', ports('a'), 5)).toBe('n.#5');
    expect(formatLink('n', [], 0)).toBe('n.#0');
  });

  it('keeps dotted, unicode and "#abc" names', () => {
    expect(formatLink('n', ports('a.b'), 0)).toBe('n.a.b');
    expect(formatLink('n', ports('日本'), 0)).toBe('n.日本');
    expect(formatLink('n', ports('#abc'), 0)).toBe('n.#abc');
  });

  it('falls back to #index for names that would not round-trip through parseLink/resolvePortIndex', () => {
    // a later duplicate would resolve to the first port with that name
    expect(formatLink('n', ports('x', 'x'), 1)).toBe('n.#1');
    expect(formatLink('n', ports('x', 'x'), 0)).toBe('n.x');
    // "#<digits>" names would parse as an index selector
    expect(formatLink('n', ports('a', '#0'), 1)).toBe('n.#1');
    // surrounding whitespace would be trimmed away by parseLink
    expect(formatLink('n', ports('x '), 0)).toBe('n.#0');
    expect(formatLink('n', ports(' '), 0)).toBe('n.#0');
  });

  it('always produces a link that parses and resolves back to the same index', () => {
    const list = ports('a', '', 'a', '#1', 'b.c', ' sp', 'x ', '#abc', '日本', '');
    for (let i = 0; i < list.length; i++) {
      const parsed = parseLink(formatLink('node_1', list, i));
      expect(parsed).not.toBeNull();
      expect(parsed!.node).toBe('node_1');
      expect(resolvePortIndex(list, parsed!.port)).toBe(i);
    }
  });
});

describe('resolvePortIndex', () => {
  const list = ports('a', '', 'b', 'a', '#abc');

  it('resolves names to the first matching port', () => {
    expect(resolvePortIndex(list, { kind: 'name', name: 'a' })).toBe(0);
    expect(resolvePortIndex(list, { kind: 'name', name: 'b' })).toBe(2);
    expect(resolvePortIndex(list, { kind: 'name', name: '#abc' })).toBe(4);
  });

  it('returns -1 for unknown names', () => {
    expect(resolvePortIndex(list, { kind: 'name', name: 'zzz' })).toBe(-1);
    expect(resolvePortIndex(list, { kind: 'name', name: 'A' })).toBe(-1);
    expect(resolvePortIndex([], { kind: 'name', name: 'a' })).toBe(-1);
  });

  it('does not match the empty name', () => {
    expect(resolvePortIndex(list, { kind: 'name', name: '' })).toBe(-1);
  });

  it('resolves index selectors when in range', () => {
    expect(resolvePortIndex(list, { kind: 'index', index: 0 })).toBe(0);
    expect(resolvePortIndex(list, { kind: 'index', index: 1 })).toBe(1);
    expect(resolvePortIndex(list, { kind: 'index', index: 4 })).toBe(4);
  });

  it('returns -1 for out-of-range or non-integer indices', () => {
    expect(resolvePortIndex(list, { kind: 'index', index: 5 })).toBe(-1);
    expect(resolvePortIndex(list, { kind: 'index', index: -1 })).toBe(-1);
    expect(resolvePortIndex(list, { kind: 'index', index: 1.5 })).toBe(-1);
    expect(resolvePortIndex(list, { kind: 'index', index: Number.NaN })).toBe(-1);
  });

  it('falls back from a "#<n>" name to index n when no port has that name', () => {
    expect(resolvePortIndex(list, { kind: 'name', name: '#1' })).toBe(1);
    expect(resolvePortIndex(list, { kind: 'name', name: '#9' })).toBe(-1);
    const named = ports('x', '#0');
    expect(resolvePortIndex(named, { kind: 'name', name: '#0' })).toBe(1);
  });
});
