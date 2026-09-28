import { fuzzyFilter, fuzzyMatch } from './fuzzy';

describe('fuzzyMatch', () => {
  it('empty query matches everything with score 0', () => {
    expect(fuzzyMatch('', 'anything')).toEqual({ score: 0, indices: [] });
  });

  it('matches subsequences case-insensitively and reports indices', () => {
    const m = fuzzyMatch('sv', 'Save');
    expect(m).not.toBeNull();
    expect(m!.indices).toEqual([0, 2]);
  });

  it('keeps highlight indices aligned with the original text when lower-casing changes its length', () => {
    // "İ".toLowerCase() is two code units ("i̇"), which used to shift every later index by one.
    expect(fuzzyMatch('st', 'İstanbul')!.indices).toEqual([1, 2]);
    expect(fuzzyMatch('ib', 'İstanbul')!.indices).toEqual([0, 5]);
    expect(fuzzyMatch('bul', 'İİİ bul')!.indices).toEqual([4, 5, 6]);
  });

  it('returns null when not a subsequence', () => {
    expect(fuzzyMatch('xyz', 'Save')).toBeNull();
    expect(fuzzyMatch('saves', 'Save')).toBeNull();
  });

  it('prefers contiguous and word-start matches', () => {
    const contiguous = fuzzyMatch('comp', 'Run: Compile')!.score;
    const scattered = fuzzyMatch('comp', 'Run: Cancel open map preview')!.score;
    expect(contiguous).toBeGreaterThan(scattered);
    const wordStart = fuzzyMatch('np', 'New panel')!.score;
    const inner = fuzzyMatch('np', 'unpack')!.score;
    expect(wordStart).toBeGreaterThan(inner);
  });

  it('treats slashes, dashes, dots and spaces as word boundaries', () => {
    expect(fuzzyMatch('sv', 'synth/voice')!.indices).toEqual([0, 6]);
    expect(fuzzyMatch('gi', 'graph-input')!.indices).toEqual([0, 6]);
  });

  it('never misses a subsequence because of a word-start jump', () => {
    expect(fuzzyMatch('ab', 'xab a')).not.toBeNull();
    expect(fuzzyMatch('ab', 'xab a')!.indices).toEqual([1, 2]);
  });

  it('handles unicode text and queries', () => {
    expect(fuzzyMatch('grü', 'Grüße')).not.toBeNull();
    expect(fuzzyMatch('✨', 'magic ✨ node')).not.toBeNull();
  });

  it('ignores whitespace in the query', () => {
    expect(fuzzyMatch('new graph', 'File: New graph')).not.toBeNull();
    expect(fuzzyMatch('   ', 'x')).toEqual({ score: 0, indices: [] });
  });
});

describe('fuzzyFilter', () => {
  const items = ['Compile', 'Cancel compile', 'Save', 'Save with message', 'Command palette'];

  it('keeps original order for an empty query', () => {
    expect(fuzzyFilter(items, '', (s) => s).map((r) => r.item)).toEqual(items);
  });

  it('filters and sorts by score (best first), ties by original order', () => {
    const res = fuzzyFilter(items, 'save', (s) => s).map((r) => r.item);
    expect(res).toEqual(['Save', 'Save with message']);
    const comp = fuzzyFilter(items, 'comp', (s) => s).map((r) => r.item);
    expect(comp[0]).toBe('Compile');
    expect(comp).toContain('Cancel compile');
  });

  it('respects a limit', () => {
    expect(fuzzyFilter(items, '', (s) => s, 2)).toHaveLength(2);
  });
});
