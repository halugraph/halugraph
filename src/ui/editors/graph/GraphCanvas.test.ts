import { attrValue, placeNewNode, selectionSummary } from './GraphCanvas';
import { DEFAULT_NODE_SIZE } from './layout';

describe('placeNewNode', () => {
  it('puts the header under the pointer without a wire', () => {
    expect(placeNewNode({ x: 100, y: 100 }, null)).toEqual({ x: 76, y: 82 });
  });
  it('puts the first input next to the pointer for a wire from an output', () => {
    const p = placeNewNode({ x: 100, y: 100 }, { node: 'a', side: 'output', index: 0 });
    expect(p.x).toBeGreaterThan(100);
    expect(p.y).toBeLessThan(100);
  });
  it('puts the node left of the pointer for a wire from an input', () => {
    const p = placeNewNode({ x: 500, y: 100 }, { node: 'a', side: 'input', index: 0 });
    expect(p.x + DEFAULT_NODE_SIZE.width).toBeLessThan(500);
  });
});

describe('selectionSummary', () => {
  it('describes the selection for screen readers', () => {
    expect(selectionSummary(new Set(), new Set())).toBe('');
    expect(selectionSummary(new Set(['osc1']), new Set())).toBe('osc1 selected');
    expect(selectionSummary(new Set(['a', 'b']), new Set())).toBe('2 nodes selected');
    expect(selectionSummary(new Set(), new Set(['e']))).toBe('1 wire selected');
    expect(selectionSummary(new Set(['a']), new Set(['e', 'f']))).toBe('1 node and 2 wires selected');
  });
});

describe('attrValue', () => {
  it('escapes quotes, backslashes and newlines for attribute selectors', () => {
    expect(attrValue('plain_id-1')).toBe('plain_id-1');
    expect(attrValue('a"b')).toBe('a\\"b');
    expect(attrValue('a\\b')).toBe('a\\\\b');
    expect(attrValue('a\nb')).toBe('a\\a b');
    const el = document.createElement('div');
    el.setAttribute('data-id', 'we"ird\\id');
    document.body.appendChild(el);
    expect(document.querySelector(`[data-id="${attrValue('we"ird\\id')}"]`)).toBe(el);
    el.remove();
  });
});
