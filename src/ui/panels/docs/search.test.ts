import { buildPages } from './pages';
import { indexPage, markdownToText, searchDocs, stem, type SearchDoc } from './search';

const pages = buildPages({
  '/d/index.md': '# Welcome\n\nvibegraph is a patching tool for artists.\n\n## Map\n\nRead [concepts](concepts.md).',
  '/d/concepts.md':
    '# Concepts\n\nGraphs hold nodes.\n\n## Ports & wires\n\nDrag from an **output** to an input to make a wire.\n\n```\n[a] ──▶ [b]\n```\n\n## Fan-in\n\nSeveral wires can go into one input.',
  '/d/keyboard-and-mouse.md': '# Keyboard and mouse\n\n| keys | what |\n|---|---|\n| `Ctrl+S` | Save |\n| `F5` | Compile |',
});
const index: SearchDoc[] = pages.map(indexPage);

describe('markdownToText', () => {
  it('strips markdown syntax but keeps code content', () => {
    expect(markdownToText('## Title\n\n- **bold** item\n> quote\n| a | b |\n|---|---|\n| `x` | y |')).toBe('Title bold item quote a b x y');
  });
});

describe('indexPage', () => {
  it('splits a page into sections by heading', () => {
    const doc = index[1];
    expect(doc.page).toBe('concepts');
    expect(doc.title).toBe('Concepts');
    expect(doc.sections.map((s) => s.anchor)).toEqual(['concepts', 'ports--wires', 'fan-in']);
    expect(doc.sections[1].heading).toBe('Ports & wires');
    expect(doc.sections[1].text).toContain('Drag from an output to an input');
    expect(doc.sections[1].text).toContain('[a] ──▶ [b]');
  });

  it('keeps text before the first heading as a section without anchor', () => {
    const [d] = [indexPage(buildPages({ '/d/x.md': 'intro text\n\n## A\n\nbody' })[0])];
    expect(d.sections[0]).toMatchObject({ anchor: null, text: 'intro text' });
  });
});

describe('searchDocs', () => {
  it('returns nothing for an empty or blank query', () => {
    expect(searchDocs(index, '')).toEqual([]);
    expect(searchDocs(index, '   ')).toEqual([]);
  });

  it('finds sections containing all terms, case-insensitively, with the section anchor', () => {
    const hits = searchDocs(index, 'WIRE input');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({ page: 'concepts', anchor: 'ports--wires', heading: 'Ports & wires', title: 'Concepts' });
    expect(hits.every((h) => h.page === 'concepts')).toBe(true);
  });

  it('ranks heading and title matches above body matches', () => {
    const hits = searchDocs(index, 'fan-in');
    expect(hits[0].anchor).toBe('fan-in');
    const concepts = searchDocs(index, 'concepts');
    expect(concepts[0].page).toBe('concepts');
  });

  it('builds a snippet around the first match with highlight ranges', () => {
    const [hit] = searchDocs(index, 'ctrl+s');
    expect(hit.page).toBe('keyboard-and-mouse');
    const marked = hit.matches.map(([a, b]) => hit.snippet.slice(a, b).toLowerCase());
    expect(marked).toContain('ctrl+s');
  });

  it('matches unicode and punctuation literally and never throws on regex characters', () => {
    expect(() => searchDocs(index, '[a] ──▶ (b')).not.toThrow();
    expect(searchDocs(index, '──▶')[0].anchor).toBe('ports--wires');
    expect(searchDocs(index, '.*')).toEqual([]);
  });

  it('matches word variants (light stemming)', () => {
    expect(stem('rewire')).toBe('rewir');
    expect(stem('wires')).toBe('wire');
    expect(stem('compiling')).toBe('compil');
    expect(stem('pan')).toBe('pan');
    expect(stem('nodes')).toBe('node');
    expect(searchDocs(index, 'wires')[0].anchor).toBe('ports--wires');
    const [hit] = searchDocs(index, 'dragging');
    expect(hit.page).toBe('concepts');
    expect(hit.matches.map(([a, b]) => hit.snippet.slice(a, b).toLowerCase())).toContain('drag');
  });

  it('respects the limit', () => {
    expect(searchDocs(index, 'a', 2)).toHaveLength(2);
  });
});
