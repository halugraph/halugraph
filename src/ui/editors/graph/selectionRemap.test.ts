import { connect, disconnect, renameNode, type GraphDoc } from '../../../shared';
import { makeRng } from '../../../shared/testHelpers';
import { remapSelection } from './selectionRemap';
import { gnode } from './test-utils';

function base(): GraphDoc {
  let doc: GraphDoc = {
    description: '',
    nodes: [gnode('a', 'ui/slider', { position: { x: 0, y: 0 } }), gnode('b', 'ui/slider', { position: { x: 300, y: 0 } }), gnode('c', 'audio/dac', { position: { x: 600, y: 0 } })],
  };
  doc = connect(doc, { node: 'a', index: 0 }, { node: 'b', index: 0 });
  doc = connect(doc, { node: 'b', index: 0 }, { node: 'c', index: 1 });
  return doc;
}

describe('remapSelection', () => {
  it('returns null when every selected id still exists (the common case, no work)', () => {
    const prev = base();
    const next = { ...prev, description: 'x' };
    expect(remapSelection(prev, next, { nodes: ['a', 'b'], edges: ['a.0->b.0'] })).toBeNull();
    expect(remapSelection(prev, next, { nodes: [], edges: [] })).toBeNull();
    expect(remapSelection(prev, prev, { nodes: ['zzz'], edges: [] })).toBeNull(); // same doc: nothing to learn
  });

  it('follows an undone rename (b2 → b) for the node and its wires', () => {
    const before = base();
    const renamed = renameNode(before, 'b', 'b2');
    // the selection after the rename, then undo brings `before` back
    expect(remapSelection(renamed, before, { nodes: ['b2'], edges: ['a.0->b2.0', 'b2.0->c.1'] })).toEqual({ nodes: ['b'], edges: ['a.0->b.0', 'b.0->c.1'] });
  });

  it('follows a redone rename (b → b2) and keeps the order of the other ids', () => {
    const before = base();
    const renamed = renameNode(before, 'b', 'b2');
    expect(remapSelection(before, renamed, { nodes: ['a', 'b', 'c'], edges: [] })).toEqual({ nodes: ['a', 'b2', 'c'], edges: [] });
  });

  it('follows several renames at once (e.g. an undo of a multi-rename paste)', () => {
    const before = base();
    const renamed = renameNode(renameNode(before, 'a', 'a9'), 'c', 'c9');
    expect(remapSelection(renamed, before, { nodes: ['a9', 'c9'], edges: [] })).toEqual({ nodes: ['a', 'c'], edges: [] });
  });

  it('drops ids of nodes that were really removed (undo of an add)', () => {
    const prev = base();
    const next: GraphDoc = { ...prev, nodes: prev.nodes.filter((n) => n.id !== 'c').map((n) => (n.id === 'b' ? { ...n, outputs: n.outputs.map((p) => ({ ...p, connection: [] })) } : n)) };
    expect(remapSelection(prev, next, { nodes: ['a', 'c'], edges: ['b.0->c.1'] })).toEqual({ nodes: ['a'], edges: [] });
  });

  it('does not guess when two vanished nodes look the same as the new one', () => {
    const prev: GraphDoc = { description: '', nodes: [gnode('x'), gnode('y')] };
    const next: GraphDoc = { description: '', nodes: [gnode('z')] };
    expect(remapSelection(prev, next, { nodes: ['x'], edges: [] })).toEqual({ nodes: [], edges: [] });
  });

  it('does not pair a vanished node with a new node that differs (type, position, action, label or ports)', () => {
    const prev: GraphDoc = { description: '', nodes: [gnode('x', 'ui/slider', { position: { x: 1, y: 2 }, action: 'hi', label: 'L' })] };
    for (const other of [
      gnode('y', 'ui/button', { position: { x: 1, y: 2 }, action: 'hi', label: 'L' }),
      gnode('y', 'ui/slider', { position: { x: 5, y: 2 }, action: 'hi', label: 'L' }),
      gnode('y', 'ui/slider', { position: { x: 1, y: 2 }, action: 'bye', label: 'L' }),
      gnode('y', 'ui/slider', { position: { x: 1, y: 2 }, action: 'hi', label: 'M' }),
      gnode('y', 'ui/slider', { position: { x: 1, y: 2 }, action: 'hi', label: 'L', inputs: [] }),
    ]) {
      expect(remapSelection(prev, { description: '', nodes: [other] }, { nodes: ['x'], edges: [] })).toEqual({ nodes: [], edges: [] });
    }
  });

  it('keeps each new node for one old node only, and never duplicates ids', () => {
    const before = base();
    const renamed = renameNode(before, 'b', 'b2');
    expect(remapSelection(renamed, before, { nodes: ['b2', 'b'], edges: [] })).toEqual({ nodes: ['b'], edges: [] });
  });

  it('drops a stale wire id whose wire is gone even though its nodes remain', () => {
    const prev = base();
    const next = disconnect(prev, { node: 'a', index: 0 }, { node: 'b', index: 0 });
    expect(next).not.toBe(prev);
    expect(remapSelection(prev, next, { nodes: ['a'], edges: ['a.0->b.0'] })).toEqual({ nodes: ['a'], edges: [] });
  });

  it('handles unicode ids, ids with dots and prototype-like names', () => {
    const prev: GraphDoc = { description: '', nodes: [gnode('klang_✨'), gnode('__proto__', 'audio/dac')] };
    const next = renameNode(renameNode(prev, 'klang_✨', 'constructor'), '__proto__', 'toString');
    expect(remapSelection(prev, next, { nodes: ['klang_✨', '__proto__'], edges: [] })).toEqual({ nodes: ['constructor', 'toString'], edges: [] });
  });

  it('random rename / undo sequences always end on existing ids (seeded)', () => {
    for (const seed of [1, 2, 3, 42, 1234]) {
      const rng = makeRng(seed);
      let doc = base();
      let sel = ['a', 'b', 'c'];
      for (let step = 0; step < 40; step++) {
        const ids = doc.nodes.map((n) => n.id);
        const from = rng.pick(ids);
        const to = `n${step}_${rng.int(1000)}`;
        const next = renameNode(doc, from, to);
        const out = remapSelection(doc, next, { nodes: sel, edges: [] });
        if (out) sel = out.nodes;
        const existing = new Set(next.nodes.map((n) => n.id));
        expect(sel.every((id) => existing.has(id)), `seed ${seed} step ${step}`).toBe(true);
        expect(sel.length, `seed ${seed} step ${step}`).toBe(3);
        doc = next;
      }
    }
  });
});
