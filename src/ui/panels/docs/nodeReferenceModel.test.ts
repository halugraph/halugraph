import { makeNodeType } from '../../test/fixtures';
import { NODE_REFERENCE_PAGE } from './pages';
import { CATEGORY_ORDER, groupColor, groupNodeTypes, nodeAnchor, nodeReferenceIndex } from './nodeReferenceModel';

const types = {
  'audio/dac': makeNodeType({ description: 'Speakers', category: 'Audio', inputs: [{ name: 'left' }, { name: 'right' }], outputs: [], function: 'Plays audio.' }),
  'audio/osc': makeNodeType({ category: 'Audio' }),
  'fx/wobble': makeNodeType({ description: 'Custom' }),
  output: makeNodeType({ description: 'The app', category: 'Core' }),
  'ui/button': makeNodeType({ category: 'UI' }),
  'zz/thing': makeNodeType({ category: 'Alpha' }),
};

describe('groupNodeTypes', () => {
  it('groups by effective category in the preferred order, then alphabetically; types sorted by name', () => {
    const groups = groupNodeTypes(types);
    expect(groups.map((g) => g.category)).toEqual(['Core', 'UI', 'Audio', 'Alpha', 'FX']);
    expect(groups.find((g) => g.category === 'Audio')!.types.map((t) => t.name)).toEqual(['audio/dac', 'audio/osc']);
    expect(groups[0].anchor).toBe('category-core');
  });

  it('is empty for no types', () => {
    expect(groupNodeTypes({})).toEqual([]);
  });

  it('CATEGORY_ORDER covers the library categories', () => {
    for (const c of ['Core', 'UI', 'Audio', 'Media', 'Graphics', 'Data', 'Math', 'Logic', 'Time', 'Text', 'MIDI', 'Input']) expect(CATEGORY_ORDER).toContain(c);
  });
});

describe('groupColor', () => {
  it('is the most common color of the group (ties: the first), not just the first type’s', () => {
    const core = groupNodeTypes({
      comment: makeNodeType({ category: 'Core', color: '#fff176' }),
      'graph-input': makeNodeType({ category: 'Core', color: '#78909c' }),
      'graph-output': makeNodeType({ category: 'Core', color: '#78909c' }),
      output: makeNodeType({ category: 'Core', color: '#f9a825' }),
    })[0];
    expect(groupColor(core)).toBe('#78909c');
    const tie = groupNodeTypes({ 'a/x': makeNodeType({ color: '#111111' }), 'a/y': makeNodeType({ color: '#222222' }) })[0];
    expect(groupColor(tie)).toBe('#111111');
    // Without own colors: the category color.
    expect(groupColor(groupNodeTypes({ 'audio/osc': makeNodeType({ category: 'Audio' }) })[0])).toBe('#7e57c2');
  });
});

describe('nodeAnchor', () => {
  it('is a stable slug per type name', () => {
    expect(nodeAnchor('audio/dac')).toBe('node-audio-dac');
    expect(nodeAnchor('graph-input')).toBe('node-graph-input');
    expect(nodeAnchor('a.b/c_d')).toBe('node-a-b-c_d');
  });
});

describe('nodeReferenceIndex', () => {
  it('indexes every type with its description, function and ports', () => {
    const doc = nodeReferenceIndex(types);
    expect(doc.page).toBe(NODE_REFERENCE_PAGE);
    expect(doc.title).toBe('Node reference');
    const dac = doc.sections.find((s) => s.heading === 'audio/dac')!;
    expect(dac.anchor).toBe('node-audio-dac');
    expect(dac.text).toContain('Speakers');
    expect(dac.text).toContain('Plays audio.');
    expect(dac.text).toContain('left');
    expect(doc.sections).toHaveLength(Object.keys(types).length);
  });
});
