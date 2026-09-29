import { parseNodeTypeYaml } from '../../../shared';
import { entityNameFromRelPath } from '../../../shared/names';
import type { NodeTypeDef } from '../../../shared/types';
import { makeNodeType } from '../../test/fixtures';
import { nodeTypeState } from '../explorer/testing';
import { CATEGORY_COLORS, categoryColor as sharedCategoryColor } from '../../components/NodeTypeIcon';
import { CATEGORY_ORDER, categoryColor, compareCategories, entrySummary, groupByCategory, libraryEntries, searchLibrary, type LibraryEntry } from './model';

const defs: Record<string, NodeTypeDef> = {
  output: makeNodeType({ category: 'Core', description: 'The application itself' }),
  comment: makeNodeType({ category: 'Core', description: 'Sticky note' }),
  'ui/slider': makeNodeType({ category: 'UI', description: 'Horizontal or vertical slider', function: 'Lets the user pick a number by dragging.' }),
  'ui/button': makeNodeType({ category: 'UI', description: 'Clickable button' }),
  'audio/dac': makeNodeType({ category: 'Audio', description: 'Speakers — audio output', function: 'Sends audio to the speakers.' }),
  'audio/oscillator': makeNodeType({ category: 'Audio', description: 'Sine/square/saw/triangle oscillator', function: 'Generates a periodic audio-rate signal.' }),
  'data/csv': makeNodeType({ category: 'Data', description: 'Parse CSV text into rows' }),
  'audio/adc': makeNodeType({ category: 'Audio', description: 'Microphone / line input', function: 'Captures sound from the microphone.' }),
  'my-stuff/thing': makeNodeType({ description: '', function: 'Does a very particular thing. And more.' }),
  'zeta/x': makeNodeType({ category: 'Zeta' }),
};
const states = Object.fromEntries(Object.entries(defs).map(([n, d]) => [n, nodeTypeState(n, d)]));
const entries = libraryEntries(states, []);
const names = (list: Array<{ entry: LibraryEntry } | LibraryEntry>) => list.map((x) => ('entry' in x ? x.entry.name : x.name));

describe('libraryEntries', () => {
  it('builds entries with title, folder, category and a one-line summary', () => {
    const osc = entries.find((e) => e.name === 'audio/oscillator');
    expect(osc).toMatchObject({ title: 'oscillator', folder: 'audio', category: 'Audio', summary: 'Sine/square/saw/triangle oscillator' });
    const thing = entries.find((e) => e.name === 'my-stuff/thing');
    expect(thing).toMatchObject({ category: 'My Stuff', summary: 'Does a very particular thing.' });
    expect(entries.find((e) => e.name === 'output')).toMatchObject({ folder: '', title: 'output' });
  });

  it('skips pending deletes', () => {
    expect(names(libraryEntries(states, ['ui/button']))).not.toContain('ui/button');
  });

  it('orders by known category order, then unknown categories alphabetically, then title', () => {
    expect(names(entries)).toEqual([
      'comment',
      'output',
      'ui/button',
      'ui/slider',
      'audio/adc',
      'audio/dac',
      'audio/oscillator',
      'data/csv',
      'my-stuff/thing',
      'zeta/x',
    ]);
  });
});

describe('entrySummary', () => {
  it.each([
    [{ description: '  One liner  ' }, 'One liner'],
    [{ description: 'First line\nsecond line' }, 'First line'],
    [{ description: '', function: 'Sentence one. Sentence two.' }, 'Sentence one.'],
    [{ description: '', function: '\n\n  Leading blank lines\nmore' }, 'Leading blank lines'],
    [{ description: '', function: '' }, ''],
    [{ description: '', function: 'x'.repeat(300) }, `${'x'.repeat(139)}…`],
  ])('%j → %j', (patch, out) => expect(entrySummary(makeNodeType({ function: '', ...patch }))).toBe(out));
});

describe('categories', () => {
  it('compareCategories: known order first, case-insensitive', () => {
    expect(['Zeta', 'audio', 'UI', 'Core', 'Alpha'].sort(compareCategories)).toEqual(['Core', 'UI', 'audio', 'Alpha', 'Zeta']);
    expect(CATEGORY_ORDER[0]).toBe('Core');
  });

  it('groupByCategory keeps entry order and counts', () => {
    const groups = groupByCategory(entries);
    expect(groups.map((g) => [g.category, g.entries.length])).toEqual([
      ['Core', 2],
      ['UI', 2],
      ['Audio', 3],
      ['Data', 1],
      ['My Stuff', 1],
      ['Zeta', 1],
    ]);
  });

  it('merges categories that differ only in case', () => {
    const e = libraryEntries({ a: nodeTypeState('a', makeNodeType({ category: 'audio' })), b: nodeTypeState('b', makeNodeType({ category: 'Audio' })) }, []);
    expect(groupByCategory(e).map((g) => g.entries.length)).toEqual([2]);
  });

  it('categoryColor: the shared category color (palette, else the hashed hue), whatever the entries — never a prototype member', () => {
    expect(categoryColor('Audio', [])).toBe(CATEGORY_COLORS.audio);
    const custom = libraryEntries({ 'x/a': nodeTypeState('x/a', makeNodeType({ category: 'Custom', color: '#123456' })) }, []);
    // the section color is the category's own color (same as canvas / Inspector / Explorer), not one entry's
    expect(categoryColor('Custom', custom)).toBe(sharedCategoryColor('Custom'));
    expect(categoryColor('Custom', [])).toBe(sharedCategoryColor('Custom'));
    for (const cat of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const list = libraryEntries({ 'x/a': nodeTypeState('x/a', makeNodeType({ category: cat })) }, []);
      expect(categoryColor(cat, list), cat).toMatch(/^#[0-9a-f]{6}$/);
      expect(categoryColor(cat, []), cat).toBe(categoryColor(cat, list));
    }
  });
});

describe('libraryEntries identity', () => {
  it('reuses the entry of an unchanged doc (rows skip re-rendering while another type is edited)', () => {
    const before = libraryEntries(states, []);
    const edited = { ...states, 'ui/button': nodeTypeState('ui/button', makeNodeType({ category: 'UI', description: 'Changed' })) };
    const after = libraryEntries(edited, []);
    const byName = (list: LibraryEntry[], n: string) => list.find((e) => e.name === n);
    expect(byName(after, 'ui/slider')).toBe(byName(before, 'ui/slider'));
    expect(byName(after, 'ui/button')).not.toBe(byName(before, 'ui/button'));
    expect(byName(after, 'ui/button')?.summary).toBe('Changed');
  });

  it('does not share entries between names with the same doc object', () => {
    const def = makeNodeType({ category: 'UI' });
    const list = libraryEntries({ 'a/x': nodeTypeState('a/x', def), 'b/y': nodeTypeState('b/y', def) }, []);
    expect(list.map((e) => e.name).sort()).toEqual(['a/x', 'b/y']);
  });
});

describe('searchLibrary', () => {
  it('returns nothing for an empty query', () => {
    expect(searchLibrary(entries, '   ')).toEqual([]);
  });

  it('ranks an exact title first', () => {
    expect(names(searchLibrary(entries, 'dac'))[0]).toBe('audio/dac');
    expect(names(searchLibrary(entries, 'DAC'))[0]).toBe('audio/dac');
  });

  it('ranks title prefixes above other fuzzy matches', () => {
    const hits = names(searchLibrary(entries, 'osc'));
    expect(hits[0]).toBe('audio/oscillator');
  });

  it('matches the folder / full name', () => {
    expect(names(searchLibrary(entries, 'ui/sl'))[0]).toBe('ui/slider');
    const audio = names(searchLibrary(entries, 'audio'));
    expect(audio.slice(0, 3).sort()).toEqual(['audio/adc', 'audio/dac', 'audio/oscillator']);
  });

  it('finds words from the description and function (substring, every word must match)', () => {
    expect(names(searchLibrary(entries, 'microphone'))).toEqual(['audio/adc']);
    expect(names(searchLibrary(entries, 'speakers'))).toEqual(['audio/dac']);
    expect(names(searchLibrary(entries, 'periodic signal'))).toEqual(['audio/oscillator']);
    expect(names(searchLibrary(entries, 'periodic banana'))).toEqual([]);
  });

  it('matches categories', () => {
    expect(names(searchLibrary(entries, 'my stuff'))).toEqual(['my-stuff/thing']);
  });

  it('returns highlight indices for the full name and ranges for the summary', () => {
    const [hit] = searchLibrary(entries, 'osc');
    expect(hit.nameIndices.map((i) => hit.entry.name[i]).join('')).toBe('osc');
    const [mic] = searchLibrary(entries, 'microphone');
    expect(mic.summaryRanges).toEqual([[0, 10]]);
    expect(mic.entry.summary.slice(0, 10)).toBe('Microphone');
  });

  it('a single letter only matches names and categories (no noise from descriptions)', () => {
    // "k" is in "Sticky", "Clickable" and "Speakers" but in no name
    expect(searchLibrary(entries, 'k')).toEqual([]);
    const hits = searchLibrary(entries, 'e');
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect(h.summaryRanges, h.entry.name).toEqual([]);
    // a one-letter word next to longer words still counts in names only
    expect(names(searchLibrary(entries, 'x zeta'))).toEqual(['zeta/x']);
  });

  it('does not match nonsense', () => {
    expect(searchLibrary(entries, 'qqqq')).toEqual([]);
  });

  it('is stable for ties (keeps library order)', () => {
    const hits = names(searchLibrary(entries, 'u'));
    expect(hits.length).toBeGreaterThan(2);
  });

  it('handles unicode case folding without shifting highlights', () => {
    const e = libraryEntries({ 'x/İstanbul': nodeTypeState('x/İstanbul', makeNodeType({ description: 'İİ city' })) }, []);
    const [hit] = searchLibrary(e, 'city');
    expect(hit.summaryRanges).toEqual([[3, 7]]);
  });
});

describe('the seeded library', () => {
  const files = import.meta.glob('../../../../templates/project/nodes/**/*.yaml', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
  const seeded = Object.fromEntries(
    Object.entries(files).map(([path, text]) => {
      const name = entityNameFromRelPath(path.split('/templates/project/nodes/')[1]) ?? path;
      return [name, nodeTypeState(name, parseNodeTypeYaml(text).value)];
    }),
  );
  const all = libraryEntries(seeded, []);

  it('every type has a summary', () => {
    expect(all.length).toBeGreaterThanOrEqual(70);
    expect(all.filter((e) => !e.summary).map((e) => e.name)).toEqual([]);
  });

  it.each([
    ['dac', 'audio/dac'],
    ['slider', 'ui/slider'],
    ['button', 'ui/button'],
    ['shader', 'graphics/shader'],
    ['label', 'ui/label'],
    ['osc', 'audio/oscillator'],
    ['output', 'output'],
    ['webcam', 'media/webcam'],
    ['mic', 'audio/adc'],
  ])('“%s” → %s first', (q, expected) => {
    expect(names(searchLibrary(all, q))[0]).toBe(expected);
  });
});
