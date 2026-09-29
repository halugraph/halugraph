import { LIBRARY_PREFS_KEY, loadLibraryCollapsed, saveLibraryCollapsed } from './prefs';

afterEach(() => vi.restoreAllMocks());

describe('library prefs', () => {
  it('round-trips the collapsed sections', () => {
    expect(loadLibraryCollapsed()).toEqual([]);
    saveLibraryCollapsed(['audio', 'recent']);
    expect(loadLibraryCollapsed()).toEqual(['audio', 'recent']);
  });

  it.each(['nope', '[]', 'null', '{"collapsed":"x"}', '{"collapsed":[1,"a","a",null]}'])('tolerates %j', (raw) => {
    localStorage.setItem(LIBRARY_PREFS_KEY, raw);
    const out = loadLibraryCollapsed();
    expect(out.every((x) => typeof x === 'string')).toBe(true);
    expect(new Set(out).size).toBe(out.length);
  });

  it('survives storage errors', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(loadLibraryCollapsed()).toEqual([]);
    expect(() => saveLibraryCollapsed(['a'])).not.toThrow();
  });
});
