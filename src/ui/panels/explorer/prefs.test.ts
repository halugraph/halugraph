import { EXPLORER_PREFS_KEY, defaultExplorerPrefs, loadExplorerPrefs, saveExplorerPrefs } from './prefs';

afterEach(() => vi.restoreAllMocks());

describe('explorer prefs', () => {
  it('defaults when nothing is stored', () => {
    expect(loadExplorerPrefs()).toEqual(defaultExplorerPrefs());
  });

  it('round-trips', () => {
    const p = { expanded: { graph: ['examples', 'examples/lib'], node: ['audio'], atto: ['audio'] }, collapsed: { graph: false, node: true, atto: true } };
    saveExplorerPrefs(p);
    expect(loadExplorerPrefs()).toEqual(p);
  });

  it.each(['not json', '42', 'null', '[]', '{"expanded":5}', '{"expanded":{"graph":[1,"a",null]},"collapsed":{"node":"yes"}}'])(
    'tolerates garbage %j',
    (raw) => {
      localStorage.setItem(EXPLORER_PREFS_KEY, raw);
      const p = loadExplorerPrefs();
      expect(p.expanded.node).toEqual([]);
      expect(p.collapsed).toEqual({ graph: false, node: false, atto: false });
      expect(p.expanded.graph.every((x) => typeof x === 'string')).toBe(true);
    },
  );

  it('keeps the valid strings of a partially valid list', () => {
    localStorage.setItem(EXPLORER_PREFS_KEY, '{"expanded":{"graph":[1,"a",null]}}');
    expect(loadExplorerPrefs().expanded.graph).toEqual(['a']);
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(loadExplorerPrefs()).toEqual(defaultExplorerPrefs());
    expect(() => saveExplorerPrefs(defaultExplorerPrefs())).not.toThrow();
  });
});
