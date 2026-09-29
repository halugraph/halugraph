import type { Diagnostic, GraphDoc } from '../../../shared/types';
import { connect, graphInterface } from '../../../shared';
import { makeGraph, makeNode } from '../../test/fixtures';
import {
  actionPlaceholder,
  alignPositions,
  checkNodeId,
  followRenames,
  graphFolder,
  graphOptions,
  hasOutputNode,
  inspectorView,
  newSubgraphDoc,
  portDisplayName,
  portWires,
  problemsFor,
  removeDanglingLink,
  sameIgnoringLayout,
  sameProblems,
  specialKind,
  structureKey,
  subgraphMismatch,
  textStats,
  typeSummary,
  wireCount,
} from './model';

const wired = (): GraphDoc => {
  let g = makeGraph([
    makeNode('slider1', 'ui/slider', { outputs: [{ name: 'value', connection: [] }, { name: 'element', connection: [] }] }),
    makeNode('osc1', 'audio/oscillator', { inputs: [{ name: 'frequency', connection: [] }, { name: '', connection: [] }], outputs: [{ name: 'signal', connection: [] }] }),
    makeNode('dac1', 'audio/dac', { inputs: [{ name: 'left', connection: [] }, { name: 'right', connection: [] }] }),
  ]);
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 0 });
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 1 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 1 });
  return g;
};

describe('inspectorView', () => {
  const graphs = { main: { doc: makeGraph([makeNode('a'), makeNode('b')]) }, other: { doc: makeGraph([makeNode('x')]) } };
  const sel = (graph: string | null, nodes: string[] = []) => ({ graph, nodes, edges: [] });

  it('is loading until the store is ready', () => {
    expect(inspectorView({ ready: false, activeGraph: 'main', selection: sel('main', ['a']), graphs })).toEqual({ kind: 'loading' });
  });

  it('is "none" when no graph is open or the open graph does not exist', () => {
    expect(inspectorView({ ready: true, activeGraph: null, selection: sel(null), graphs })).toEqual({ kind: 'none' });
    expect(inspectorView({ ready: true, activeGraph: 'gone', selection: sel('gone', ['a']), graphs })).toEqual({ kind: 'none' });
  });

  it('shows graph properties when nothing is selected', () => {
    expect(inspectorView({ ready: true, activeGraph: 'main', selection: sel('main'), graphs })).toEqual({ kind: 'graph', graph: 'main' });
  });

  it('follows the selection graph when no editor is active', () => {
    expect(inspectorView({ ready: true, activeGraph: null, selection: sel('other', ['x']), graphs })).toEqual({ kind: 'node', graph: 'other', nodeId: 'x' });
  });

  it('ignores a selection that belongs to another graph than the active one', () => {
    expect(inspectorView({ ready: true, activeGraph: 'main', selection: sel('other', ['x']), graphs })).toEqual({ kind: 'graph', graph: 'main' });
  });

  it('one node → node view; stale / duplicate ids are dropped', () => {
    expect(inspectorView({ ready: true, activeGraph: 'main', selection: sel('main', ['a', 'ghost', 'a']), graphs })).toEqual({
      kind: 'node',
      graph: 'main',
      nodeId: 'a',
    });
    expect(inspectorView({ ready: true, activeGraph: 'main', selection: sel('main', ['ghost']), graphs })).toEqual({ kind: 'graph', graph: 'main' });
  });

  it('several nodes → multi view in selection order', () => {
    expect(inspectorView({ ready: true, activeGraph: 'main', selection: sel('main', ['b', 'a']), graphs })).toEqual({
      kind: 'multi',
      graph: 'main',
      nodeIds: ['b', 'a'],
    });
  });

  it('a graph literally named __proto__ is not confused with Object.prototype', () => {
    expect(inspectorView({ ready: true, activeGraph: '__proto__', selection: sel('__proto__'), graphs })).toEqual({ kind: 'none' });
    expect(inspectorView({ ready: true, activeGraph: 'toString', selection: sel('toString'), graphs })).toEqual({ kind: 'none' });
  });
});

describe('checkNodeId', () => {
  const g = makeGraph([makeNode('osc1'), makeNode('slider1')]);

  it('accepts the current id and free valid ids (trimmed)', () => {
    expect(checkNodeId('osc1', g, 'osc1')).toEqual({ ok: true, id: 'osc1' });
    expect(checkNodeId('  lead_osc-2 ', g, 'osc1')).toEqual({ ok: true, id: 'lead_osc-2' });
    expect(checkNodeId('_x', g, 'osc1')).toEqual({ ok: true, id: '_x' });
  });

  it('rejects empty ids', () => {
    expect(checkNodeId('   ', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/required/i) });
  });

  it('rejects ids used by another node', () => {
    const r = checkNodeId('slider1', g, 'osc1');
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('slider1') });
    expect(r.ok === false && r.message).toMatch(/already/);
  });

  it('explains why an id is invalid and suggests a fix', () => {
    expect(checkNodeId('1osc', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/start with a letter or _/i), suggestion: 'n1osc' });
    expect(checkNodeId('-osc', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/start with a letter or _/i) });
    expect(checkNodeId('osc.a', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/dot/i), suggestion: 'osc_a' });
    expect(checkNodeId('my osc', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/space/i), suggestion: 'my_osc' });
    expect(checkNodeId('ösc', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringContaining('ö'), suggestion: '_sc' });
    expect(checkNodeId('__proto__', g, 'osc1')).toMatchObject({ ok: false, message: expect.stringMatching(/reserved/i) });
  });

  it('does not suggest a taken id', () => {
    const r = checkNodeId('slider 1', makeGraph([makeNode('slider_1'), makeNode('x')]), 'x');
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.suggestion).toBe('slider_2');
  });

  it('suggests the next free number for a taken id (slider1 → slider2, not slider12)', () => {
    const taken = makeGraph([makeNode('osc1'), makeNode('slider1'), makeNode('a9'), makeNode('a10'), makeNode('osc'), makeNode('me')]);
    expect(checkNodeId('slider1', taken, 'me')).toMatchObject({ ok: false, suggestion: 'slider2' });
    expect(checkNodeId('a9', taken, 'me')).toMatchObject({ ok: false, suggestion: 'a11' });
    expect(checkNodeId('osc', taken, 'me')).toMatchObject({ ok: false, suggestion: 'osc2' });
    expect(checkNodeId('osc1', taken, 'me')).toMatchObject({ ok: false, suggestion: 'osc2' });
  });
});

describe('textStats', () => {
  it.each([
    ['', 0, 0],
    ['   ', 3, 0],
    ['Hello world', 11, 2],
    ['  a\n\nb\tc  ', 10, 3],
    ['🎹 synth ✨', 9, 3],
  ])('%j → %i chars, %i words', (text, chars, words) => {
    expect(textStats(text)).toEqual({ chars, words });
  });
});

describe('ports', () => {
  it('portDisplayName shows unnamed ports with their index', () => {
    expect(portDisplayName({ name: 'freq', connection: [] }, 0)).toBe('freq');
    expect(portDisplayName({ name: '', connection: [] }, 3)).toBe('(unnamed #3)');
    expect(portDisplayName({ name: '   ', connection: [] }, 1)).toBe('(unnamed #1)');
  });


  it('portWires resolves peers of outputs and inputs (named and unnamed)', () => {
    const g = wired();
    expect(portWires(g, 'slider1', 'output', 0)).toEqual([
      { link: 'osc1.frequency', label: 'osc1.frequency', peer: { node: 'osc1', index: 0 } },
      { link: 'osc1.#1', label: 'osc1.#1', peer: { node: 'osc1', index: 1 } },
    ]);
    expect(portWires(g, 'osc1', 'input', 1)).toEqual([{ link: 'slider1.value', label: 'slider1.value', peer: { node: 'slider1', index: 0 } }]);
    expect(portWires(g, 'dac1', 'input', 1)).toEqual([{ link: 'osc1.signal', label: 'osc1.signal', peer: { node: 'osc1', index: 0 } }]);
  });

  it('portWires marks dangling / malformed links (peer null) and tolerates bad refs', () => {
    const g = makeGraph([makeNode('a', 'x', { outputs: [{ name: 'o', connection: ['ghost.in', 'nodot', 'a.#9'] }] })]);
    expect(portWires(g, 'a', 'output', 0)).toEqual([
      { link: 'ghost.in', label: 'ghost.in', peer: null },
      { link: 'nodot', label: 'nodot', peer: null },
      { link: 'a.#9', label: 'a.#9', peer: null },
    ]);
    expect(portWires(g, 'a', 'output', 5)).toEqual([]);
    expect(portWires(g, 'missing', 'input', 0)).toEqual([]);
  });

  it('wireCount counts edges', () => {
    expect(wireCount(wired())).toBe(4);
    expect(wireCount(makeGraph())).toBe(0);
  });
});

describe('typeSummary', () => {
  it('counts types, most frequent first, then by name', () => {
    const nodes = [makeNode('a', 'ui/slider'), makeNode('b', 'audio/osc'), makeNode('c', 'ui/slider'), makeNode('d', 'audio/dac')];
    expect(typeSummary(nodes)).toEqual([
      { type: 'ui/slider', count: 2 },
      { type: 'audio/dac', count: 1 },
      { type: 'audio/osc', count: 1 },
    ]);
    expect(typeSummary([])).toEqual([]);
  });
});

describe('alignPositions', () => {
  const g = makeGraph([
    makeNode('a', 'x', { position: { x: 100, y: 50 } }),
    makeNode('b', 'x', { position: { x: 40, y: 300 } }),
    makeNode('c', 'x', { position: undefined }),
    makeNode('d', 'x', { position: { x: 500, y: 10 } }),
  ]);

  it('aligns left edges to the leftmost node (nodes without position are skipped)', () => {
    expect(alignPositions(g, ['a', 'b', 'c'], 'left')).toEqual({ a: { x: 40, y: 50 }, b: { x: 40, y: 300 } });
  });

  it('aligns top edges to the topmost node', () => {
    expect(alignPositions(g, ['a', 'b', 'd'], 'top')).toEqual({ a: { x: 100, y: 10 }, b: { x: 40, y: 10 }, d: { x: 500, y: 10 } });
  });

  it('returns nothing when fewer than two positioned nodes', () => {
    expect(alignPositions(g, ['a', 'c'], 'left')).toEqual({});
    expect(alignPositions(g, ['ghost', 'c'], 'top')).toEqual({});
  });
});

describe('subgraphs', () => {
  it('subgraphMismatch is null when names match in order', () => {
    const node = makeNode('v', 'subgraph', { inputs: [{ name: 'freq', connection: [] }], outputs: [{ name: 'sig', connection: [] }] });
    expect(subgraphMismatch(node, { inputs: [{ name: 'freq' }], outputs: [{ name: 'sig' }] })).toBeNull();
  });

  it('subgraphMismatch lists missing / extra ports per side', () => {
    const node = makeNode('v', 'subgraph', { inputs: [{ name: 'freq', connection: [] }, { name: 'old', connection: [] }], outputs: [] });
    expect(subgraphMismatch(node, { inputs: [{ name: 'freq' }, { name: 'gate' }], outputs: [{ name: 'sig' }] })).toEqual({
      missing: ['gate', 'sig'],
      extra: ['old'],
      reordered: false,
    });
  });

  it('subgraphMismatch detects a pure reorder', () => {
    const node = makeNode('v', 'subgraph', { inputs: [{ name: 'b', connection: [] }, { name: 'a', connection: [] }] });
    expect(subgraphMismatch(node, { inputs: [{ name: 'a' }, { name: 'b' }], outputs: [] })).toEqual({ missing: [], extra: [], reordered: true });
  });

  it('graphFolder / graphOptions group graphs by folder, excluding the current one', () => {
    expect(graphFolder('main')).toBe('');
    expect(graphFolder('synth/lib/voice')).toBe('synth/lib');
    expect(graphOptions(['main', 'synth/voice', 'examples/b', 'examples/a', 'zeta', 'synth/filter'], 'main')).toEqual([
      { folder: '', graphs: ['zeta'] },
      { folder: 'examples', graphs: ['examples/a', 'examples/b'] },
      { folder: 'synth', graphs: ['synth/filter', 'synth/voice'] },
    ]);
    expect(graphOptions(['main'], 'main')).toEqual([]);
  });

  it('newSubgraphDoc has one graph-input and one graph-output node', () => {
    const doc = newSubgraphDoc();
    expect(doc.nodes.map((n) => n.type)).toEqual(['graph-input', 'graph-output']);
    expect(graphInterface(doc)).toEqual({ inputs: [{ name: 'in' }], outputs: [{ name: 'out' }] });
    for (const n of doc.nodes) expect(n.position).toBeDefined();
  });
});

describe('change detection', () => {
  it('sameIgnoringLayout ignores position / size only', () => {
    const a = makeNode('a', 'x', { position: { x: 1, y: 2 } });
    expect(sameIgnoringLayout(a, a)).toBe(true);
    expect(sameIgnoringLayout(a, { ...a, position: { x: 5, y: 5 }, size: { width: 1, height: 1 } })).toBe(true);
    expect(sameIgnoringLayout(a, { ...a, action: 'new' })).toBe(false);
    expect(sameIgnoringLayout(a, { ...a, inputs: [...a.inputs] })).toBe(true); // copied, same content
    expect(sameIgnoringLayout(a, { ...a, inputs: [{ name: 'x', connection: [] }] })).toBe(false);
    expect(sameIgnoringLayout({ ...a, extra: { k: 1 } }, { ...a, extra: { k: 2 } })).toBe(false);
    expect(sameIgnoringLayout(a, { ...a, label: 'L' })).toBe(false);
  });

  it('structureKey changes with ids, types, labels and port names — not with positions or actions', () => {
    const g = wired();
    const k = structureKey(g);
    expect(structureKey(g)).toBe(k);
    expect(structureKey({ ...g, nodes: g.nodes.map((n) => ({ ...n, position: { x: 9, y: 9 }, action: 'x' })) })).toBe(k);
    expect(structureKey({ ...g, nodes: g.nodes.map((n, i) => (i === 0 ? { ...n, label: 'L' } : n)) })).not.toBe(k);
    expect(structureKey({ ...g, nodes: g.nodes.map((n, i) => (i === 2 ? { ...n, inputs: [{ name: 'l', connection: [] }] } : n)) })).not.toBe(k);
    expect(structureKey({ ...g, nodes: g.nodes.slice(1) })).not.toBe(k);
  });
});

describe('misc helpers', () => {
  it('specialKind labels the special node types', () => {
    expect(specialKind('output')).toBe('App');
    expect(specialKind('freeform')).toBe('Freeform');
    expect(specialKind('graph-input')).toBe('Graph input');
    expect(specialKind('graph-output')).toBe('Graph output');
    expect(specialKind('subgraph')).toBe('Subgraph');
    expect(specialKind('comment')).toBe('Comment');
    expect(specialKind('ui/slider')).toBeNull();
  });

  it('actionPlaceholder gives a relevant example', () => {
    expect(actionPlaceholder('output')).toMatch(/app/i);
    expect(actionPlaceholder('audio/oscillator')).toMatch(/e\.g\./);
    expect(actionPlaceholder('ui/slider')).toMatch(/e\.g\./);
    expect(actionPlaceholder('comment')).toMatch(/note/i);
    expect(actionPlaceholder('something/else')).toMatch(/e\.g\./);
  });

  it('actionPlaceholder fits graph ports and freeform nodes (not the generic example)', () => {
    const generic = actionPlaceholder('something/else');
    for (const type of ['graph-input', 'graph-output', 'freeform']) expect(actionPlaceholder(type)).not.toBe(generic);
    expect(actionPlaceholder('graph-input')).toMatch(/input|in\b/i);
    expect(actionPlaceholder('graph-output')).toMatch(/output|out\b/i);
  });

  it('hasOutputNode', () => {
    expect(hasOutputNode(makeGraph([makeNode('a', 'output')]))).toBe(true);
    expect(hasOutputNode(makeGraph([makeNode('a', 'ui/x')]))).toBe(false);
  });

  it('problemsFor filters by graph (and node) and sorts errors first', () => {
    const d = (id: string, severity: Diagnostic['severity'], graph?: string, node?: string): Diagnostic => ({
      id,
      severity,
      code: 'c',
      message: id,
      source: 'validator',
      ...(graph ? { graph } : {}),
      ...(node ? { node } : {}),
    });
    const all = [d('i', 'info', 'main'), d('w', 'warning', 'main', 'a'), d('e', 'error', 'main', 'b'), d('o', 'error', 'other'), d('x', 'error')];
    expect(problemsFor(all, 'main').map((p) => p.id)).toEqual(['e', 'w', 'i']);
    expect(problemsFor(all, 'main', 'a').map((p) => p.id)).toEqual(['w']);
  });
});

describe('removeDanglingLink', () => {
  const dangling = (): GraphDoc => {
    const g = wired();
    return {
      ...g,
      nodes: g.nodes.map((n) =>
        n.id === 'osc1'
          ? { ...n, inputs: [{ ...n.inputs[0], connection: [...n.inputs[0].connection, 'ghost.x', 'slider1.nope'], extra: { type: 'number' } }, n.inputs[1]] }
          : n,
      ),
    };
  };

  it('removes exactly that dangling link, keeping the other links, Port.extra and untouched nodes', () => {
    const g = dangling();
    const next = removeDanglingLink(g, 'osc1', 'input', 0, 'ghost.x');
    const osc = next.nodes[1];
    expect(osc.inputs[0]).toEqual({ name: 'frequency', connection: ['slider1.value', 'slider1.nope'], extra: { type: 'number' } });
    expect(osc.inputs[1]).toBe(g.nodes[1].inputs[1]);
    expect(next.nodes[0]).toBe(g.nodes[0]);
    expect(next.nodes[2]).toBe(g.nodes[2]);
    // never mutates
    expect(g.nodes[1].inputs[0].connection).toEqual(['slider1.value', 'ghost.x', 'slider1.nope']);
    // a link to an existing node but a missing port is dangling too
    expect(removeDanglingLink(next, 'osc1', 'input', 0, 'slider1.nope').nodes[1].inputs[0].connection).toEqual(['slider1.value']);
  });

  it('is a no-op (same reference) for real wires, unknown links, nodes or ports', () => {
    const g = dangling();
    expect(removeDanglingLink(g, 'osc1', 'input', 0, 'slider1.value')).toBe(g);
    expect(removeDanglingLink(g, 'osc1', 'input', 0, 'not.there')).toBe(g);
    expect(removeDanglingLink(g, 'nobody', 'input', 0, 'ghost.x')).toBe(g);
    expect(removeDanglingLink(g, 'osc1', 'input', 7, 'ghost.x')).toBe(g);
    expect(removeDanglingLink(g, 'osc1', 'output', 0, 'ghost.x')).toBe(g);
  });

  it('works on outputs', () => {
    const g = wired();
    const withGhost: GraphDoc = { ...g, nodes: g.nodes.map((n) => (n.id === 'dac1' ? n : n.id === 'osc1' ? { ...n, outputs: [{ ...n.outputs[0], connection: ['ghost.in', ...n.outputs[0].connection] }] } : n)) };
    expect(removeDanglingLink(withGhost, 'osc1', 'output', 0, 'ghost.in').nodes[1].outputs[0].connection).toEqual(['dac1.left', 'dac1.right']);
  });
});

describe('sameProblems', () => {
  const d = (id: string, message = id): Diagnostic => ({ id, severity: 'warning', code: 'c', message, source: 'validator', graph: 'main' });
  it('compares what the Inspector shows (id, severity, message, location), not object identity', () => {
    expect(sameProblems([], [])).toBe(true);
    expect(sameProblems([d('a')], [d('a')])).toBe(true);
    expect(sameProblems([d('a')], [d('a', 'changed')])).toBe(false);
    expect(sameProblems([d('a')], [{ ...d('a'), severity: 'error' }])).toBe(false);
    expect(sameProblems([d('a')], [{ ...d('a'), node: 'x' }])).toBe(false);
    expect(sameProblems([d('a'), d('b')], [d('b'), d('a')])).toBe(false);
    expect(sameProblems([d('a')], [d('a'), d('b')])).toBe(false);
  });
});

describe('inspectorView at scale', () => {
  it('handles a 2000-node graph with everything selected', () => {
    const nodes = Array.from({ length: 2000 }, (_, i) => makeNode(`n${i}`));
    const ids = nodes.map((n) => n.id);
    const view = inspectorView({ ready: true, activeGraph: 'main', selection: { graph: 'main', nodes: [...ids, 'gone', ...ids] }, graphs: { main: { doc: makeGraph(nodes) } } });
    expect(view).toEqual({ kind: 'multi', graph: 'main', nodeIds: ids });
  });
});

describe('followRenames', () => {
  const before = makeGraph([makeNode('a', 'ui/x'), makeNode('b', 'ui/y'), makeNode('c', 'ui/z')]);
  const renamed = makeGraph([makeNode('a', 'ui/x'), makeNode('bee', 'ui/y'), makeNode('c', 'ui/z')]);

  it('an id that vanished follows the node at the same place (same type)', () => {
    expect(followRenames(before, renamed, ['b', 'c'])).toEqual(['bee', 'c']);
    expect(followRenames(renamed, before, ['bee'])).toEqual(['b']);
  });

  it('returns the same array when nothing needs to change', () => {
    const ids = ['a', 'c'];
    expect(followRenames(before, renamed, ids)).toBe(ids);
    expect(followRenames(before, before, ['b'])).toEqual(['b']);
  });

  it('does not guess when nodes were added / removed, the type differs or the new id was already there', () => {
    expect(followRenames(before, makeGraph([makeNode('a', 'ui/x'), makeNode('c', 'ui/z')]), ['b'])).toEqual(['b']);
    expect(followRenames(before, makeGraph([makeNode('a', 'ui/x'), makeNode('bee', 'ui/other'), makeNode('c', 'ui/z')]), ['b'])).toEqual(['b']);
    expect(followRenames(before, makeGraph([makeNode('a', 'ui/x'), makeNode('a', 'ui/y'), makeNode('c', 'ui/z')]), ['b'])).toEqual(['b']);
  });
});
