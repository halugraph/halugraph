import { extractSubgraph, findNode, getEdges, graphInterface, syncSubgraphPorts } from './graph';
import type { GraphDoc } from './types';
import { deepFreeze, invariantProblems, mkGraph, mkNode, rawWire } from './testHelpers';

/**
 * kbd.note → osc.frequency ; kbd.gate → env.gate
 * osc.signal → vca.signal ; env.envelope → vca.gain
 * vca.signal → dac.left, dac.right ; lbl.element → out.content (untouched)
 */
function synth(): GraphDoc {
  const g = mkGraph([
    mkNode('kbd', 'ui/keyboard', [], ['note', 'gate', 'element'], { position: { x: 0, y: 0 } }),
    mkNode('osc', 'audio/oscillator', ['frequency'], ['signal'], { position: { x: 200, y: 0 } }),
    mkNode('env', 'audio/envelope', ['gate'], ['envelope'], { position: { x: 200, y: 100 } }),
    mkNode('vca', 'audio/gain', ['signal', 'gain'], ['signal'], { position: { x: 400, y: 50 } }),
    mkNode('dac', 'audio/dac', ['left', 'right'], [], { position: { x: 600, y: 50 } }),
    mkNode('out', 'output', ['content'], [], { position: { x: 600, y: 200 } }),
  ]);
  rawWire(
    g,
    ['kbd.note', 'osc.frequency'],
    ['kbd.gate', 'env.gate'],
    ['osc.signal', 'vca.signal'],
    ['env.envelope', 'vca.gain'],
    ['vca.signal', 'dac.left'],
    ['vca.signal', 'dac.right'],
    ['kbd.element', 'out.content'],
  );
  return deepFreeze(g);
}

const valid = (g: GraphDoc) => expect(invariantProblems(g, new Set())).toEqual([]);
const edgeIds = (g: GraphDoc) => getEdges(g).map((e) => e.id);

describe('extractSubgraph', () => {
  it('turns boundary wires into graph-input / graph-output nodes and a subgraph node', () => {
    const { parent, child, subgraphNodeId } = extractSubgraph(synth(), ['osc', 'env', 'vca'], 'synth/voice');
    expect(subgraphNodeId).toBe('voice1');

    // child: the three nodes + 2 inputs + 1 output
    expect(child.nodes.map((n) => [n.id, n.type])).toEqual([
      ['osc', 'audio/oscillator'],
      ['env', 'audio/envelope'],
      ['vca', 'audio/gain'],
      ['graph-input1', 'graph-input'],
      ['graph-input2', 'graph-input'],
      ['graph-output1', 'graph-output'],
    ]);
    expect(graphInterface(child)).toEqual({ inputs: [{ name: 'frequency' }, { name: 'gate' }], outputs: [{ name: 'signal' }] });
    expect(edgeIds(child).sort()).toEqual(
      ['osc.0->vca.0', 'env.0->vca.1', 'graph-input1.0->osc.0', 'graph-input2.0->env.0', 'vca.0->graph-output1.0'].sort(),
    );
    valid(child);

    // parent: selection replaced by the subgraph node, wired to the outside peers
    const sub = findNode(parent, 'voice1')!;
    expect(sub).toMatchObject({ type: 'subgraph', graph: 'synth/voice', action: '' });
    expect(sub.inputs.map((p) => p.name)).toEqual(['frequency', 'gate']);
    expect(sub.outputs.map((p) => p.name)).toEqual(['signal']);
    expect(parent.nodes.map((n) => n.id)).toEqual(['kbd', 'dac', 'out', 'voice1']);
    expect(edgeIds(parent)).toEqual(['kbd.0->voice1.0', 'kbd.1->voice1.1', 'kbd.2->out.0', 'voice1.0->dac.0', 'voice1.0->dac.1']);
    valid(parent);
  });

  it('places the subgraph node at the selection centroid and IO nodes beside the selection', () => {
    const { parent, child } = extractSubgraph(synth(), ['osc', 'env', 'vca'], 'voice');
    expect(findNode(parent, 'voice1')!.position).toEqual({ x: 267, y: 50 });
    expect(findNode(child, 'graph-input1')!.position).toEqual({ x: -50, y: 0 });
    expect(findNode(child, 'graph-input2')!.position).toEqual({ x: -50, y: 100 });
    expect(findNode(child, 'graph-output1')!.position).toEqual({ x: 650, y: 0 });
  });

  it('the parent subgraph node already matches the child interface', () => {
    const { parent, child, subgraphNodeId } = extractSubgraph(synth(), ['osc', 'env', 'vca'], 'voice');
    expect(syncSubgraphPorts(parent, subgraphNodeId, graphInterface(child))).toBe(parent);
  });

  it('groups incoming wires by outside source (one graph-input fans out inside)', () => {
    const g = mkGraph([mkNode('src', 't', [], ['v']), mkNode('a', 't', ['x'], []), mkNode('b', 't', ['y'], [])]);
    rawWire(g, ['src.v', 'a.x'], ['src.v', 'b.y']);
    const { parent, child } = extractSubgraph(g, ['a', 'b'], 'ab');
    expect(graphInterface(child).inputs).toEqual([{ name: 'x' }]);
    expect(edgeIds(child)).toEqual(['graph-input1.0->a.0', 'graph-input1.0->b.0']);
    expect(edgeIds(parent)).toEqual(['src.0->ab1.0']);
    valid(parent);
    valid(child);
  });

  it('groups outgoing wires by inside source (one graph-output fans out outside) and keeps fan-in order', () => {
    const g = mkGraph([
      mkNode('first', 't', [], ['el']),
      mkNode('lbl', 'ui/label', [], ['element']),
      mkNode('last', 't', [], ['el']),
      mkNode('out', 'output', ['content'], []),
      mkNode('panel', 't', ['children'], []),
    ]);
    rawWire(g, ['first.el', 'out.content'], ['lbl.element', 'out.content'], ['last.el', 'out.content'], ['lbl.element', 'panel.children']);
    const { parent, child } = extractSubgraph(g, ['lbl'], 'ui/lbl');
    expect(graphInterface(child).outputs).toEqual([{ name: 'element' }]);
    expect(findNode(parent, 'out')!.inputs[0].connection).toEqual(['first.el', 'lbl1.element', 'last.el']);
    expect(findNode(parent, 'panel')!.inputs[0].connection).toEqual(['lbl1.element']);
    valid(parent);
  });

  it('keeps fan-in order inside the child: boundary links are replaced in place (ui/layout children order)', () => {
    const g = mkGraph([
      mkNode('b1', 'ui/button', [], ['element']),
      mkNode('s1', 'ui/slider', [], ['element']),
      mkNode('l1', 'ui/label', [], ['element']),
      mkNode('lay', 'ui/layout', ['children'], ['element']),
    ]);
    rawWire(g, ['b1.element', 'lay.children'], ['s1.element', 'lay.children'], ['l1.element', 'lay.children']);
    const { child, parent } = extractSubgraph(deepFreeze(g), ['b1', 'l1', 'lay'], 'ui/group');
    expect(findNode(child, 'lay')!.inputs[0].connection).toEqual(['b1.element', 'graph-input1.children', 'l1.element']);
    expect(findNode(child, 'graph-input1')!.outputs[0].connection).toEqual(['lay.children']);
    valid(child);
    valid(parent);
  });

  it('keeps link order on inner output ports too (several outside targets share one graph-output)', () => {
    const g = mkGraph([
      mkNode('src', 't', [], ['o']),
      mkNode('in1', 't', ['i'], []),
      mkNode('ext1', 't', ['i'], []),
      mkNode('in2', 't', ['i'], []),
      mkNode('ext2', 't', ['i'], []),
    ]);
    rawWire(g, ['src.o', 'in1.i'], ['src.o', 'ext1.i'], ['src.o', 'in2.i'], ['src.o', 'ext2.i']);
    const { child, parent } = extractSubgraph(deepFreeze(g), ['src', 'in1', 'in2'], 'fan');
    expect(findNode(child, 'src')!.outputs[0].connection).toEqual(['in1.i', 'graph-output1.o', 'in2.i']);
    expect(edgeIds(parent)).toEqual(['fan1.0->ext1.0', 'fan1.0->ext2.0']);
    valid(child);
    valid(parent);
  });

  it('boundary wires listed on one side only still become proper interface wires', () => {
    const g = mkGraph([mkNode('s', 't', [], ['o']), mkNode('a', 't', ['i'], ['o']), mkNode('d', 't', ['i'], [])]);
    g.nodes[0].outputs[0].connection.push('a.i'); // only the outside end lists the incoming wire
    g.nodes[1].outputs[0].connection.push('d.i'); // only the inside end lists the outgoing wire
    const { child, parent } = extractSubgraph(deepFreeze(g), ['a'], 'one');
    expect(edgeIds(child)).toEqual(['a.0->graph-output1.0', 'graph-input1.0->a.0']);
    expect(edgeIds(parent)).toEqual(['s.0->one1.0', 'one1.0->d.0']);
    valid(child);
    valid(parent);
  });

  it('de-duplicates interface names', () => {
    const g = mkGraph([
      mkNode('s1', 't', [], ['o']),
      mkNode('s2', 't', [], ['o']),
      mkNode('a', 't', ['in'], ['out']),
      mkNode('b', 't', ['in'], ['out']),
      mkNode('d', 't', ['x', 'y'], []),
    ]);
    rawWire(g, ['s1.o', 'a.in'], ['s2.o', 'b.in'], ['a.out', 'd.x'], ['b.out', 'd.y']);
    const { child, parent } = extractSubgraph(g, ['a', 'b'], 'pair');
    expect(graphInterface(child)).toEqual({ inputs: [{ name: 'in' }, { name: 'in2' }], outputs: [{ name: 'out' }, { name: 'out2' }] });
    expect(edgeIds(parent)).toEqual(['s1.0->pair1.0', 's2.0->pair1.1', 'pair1.0->d.0', 'pair1.1->d.1']);
    valid(parent);
    valid(child);
  });

  it('names unnamed inner ports "in" / "out"', () => {
    const g = mkGraph([mkNode('s', 't', [], ['o']), mkNode('a', 't', [''], ['']), mkNode('d', 't', ['i'], [])]);
    rawWire(g, ['s.o', 'a.#0'], ['a.#0', 'd.i']);
    const { child } = extractSubgraph(g, ['a'], 'x');
    expect(graphInterface(child)).toEqual({ inputs: [{ name: 'in' }], outputs: [{ name: 'out' }] });
    valid(child);
  });

  it('keeps internal wires, self-loops and dangling links to selected nodes', () => {
    const g = mkGraph([mkNode('a', 't', ['i'], ['o']), mkNode('b', 't', ['i'], ['o'])]);
    rawWire(g, ['a.o', 'b.i'], ['b.o', 'b.i']);
    g.nodes[0].inputs[0].connection.push('b.missing', 'ghost.x');
    const { child, parent } = extractSubgraph(g, ['a', 'b'], 'inner');
    expect(edgeIds(child)).toEqual(['a.0->b.0', 'b.0->b.0']);
    expect(findNode(child, 'a')!.inputs[0].connection).toEqual(['b.missing']);
    expect(graphInterface(child)).toEqual({ inputs: [], outputs: [] });
    expect(parent.nodes.map((n) => n.id)).toEqual(['inner1']);
    expect(findNode(parent, 'inner1')).toMatchObject({ inputs: [], outputs: [] });
  });

  it('keeps graph-level nodes (graph-input, graph-output, output) in the parent', () => {
    const g = mkGraph([
      mkNode('gi', 'graph-input', [], ['freq']),
      mkNode('osc', 'audio/oscillator', ['frequency'], ['signal']),
      mkNode('go', 'graph-output', ['signal'], []),
      mkNode('app', 'output', ['content'], []),
    ]);
    rawWire(g, ['gi.freq', 'osc.frequency'], ['osc.signal', 'go.signal'], ['osc.signal', 'app.content']);
    const { parent, child, subgraphNodeId } = extractSubgraph(g, ['gi', 'osc', 'go', 'app'], 'inner');
    expect(parent.nodes.map((n) => n.id)).toEqual(['gi', 'go', 'app', 'inner1']);
    expect(child.nodes.map((n) => n.type)).toEqual(['audio/oscillator', 'graph-input', 'graph-output']);
    expect(graphInterface(child)).toEqual({ inputs: [{ name: 'frequency' }], outputs: [{ name: 'signal' }] });
    expect(syncSubgraphPorts(parent, subgraphNodeId, graphInterface(child))).toBe(parent);
    expect(edgeIds(parent)).toEqual(['gi.0->inner1.0', 'inner1.0->go.0', 'inner1.0->app.0']);
    valid(parent);
    valid(child);
    // selecting only graph-level nodes is a no-op
    expect(extractSubgraph(g, ['gi', 'go', 'app'], 'inner').parent).toBe(g);
  });

  it('avoids subgraph node id collisions', () => {
    const g = mkGraph([mkNode('voice1', 't'), mkNode('a', 't')]);
    expect(extractSubgraph(g, ['a'], 'voice').subgraphNodeId).toBe('voice2');
  });

  it('handles nodes without positions', () => {
    const g = mkGraph([mkNode('a', 't', ['i'], []), mkNode('b', 't', [], ['o'])]);
    rawWire(g, ['b.o', 'a.i']);
    const { parent, child } = extractSubgraph(g, ['a'], 'x');
    expect(findNode(parent, 'x1')!.position).toEqual({ x: 0, y: 0 });
    expect(findNode(child, 'graph-input1')!.position).toEqual({ x: -250, y: 0 });
  });

  it('is a no-op for an empty / unknown selection or an invalid child name', () => {
    const g = synth();
    for (const [ids, name] of [
      [[], 'voice'],
      [['nope'], 'voice'],
      [['osc'], ''],
      [['osc'], '../evil'],
      [['osc'], 'has space'],
    ] as [string[], string][]) {
      const r = extractSubgraph(g, ids, name);
      expect(r.parent).toBe(g);
      expect(r.child).toEqual({ description: '', nodes: [] });
      expect(r.subgraphNodeId).toBe('');
    }
  });

  it('extracting everything leaves the output node and the subgraph node', () => {
    const g = synth();
    const { parent, child } = extractSubgraph(g, g.nodes.map((n) => n.id), 'all');
    expect(parent.nodes.map((n) => n.id)).toEqual(['out', 'all1']);
    expect(edgeIds(parent)).toEqual(['all1.0->out.0']);
    expect(child.nodes.map((n) => n.id)).toEqual(['kbd', 'osc', 'env', 'vca', 'dac', 'graph-output1']);
    expect(edgeIds(child)).toHaveLength(7);
    expect(graphInterface(child)).toEqual({ inputs: [], outputs: [{ name: 'element' }] });
    valid(parent);
    valid(child);
  });
});

describe('extractSubgraph keeps attachments on the moved nodes', () => {
  it('moved nodes carry theirs into the child; nodes staying in the parent keep theirs', () => {
    const g = JSON.parse(JSON.stringify(synth())) as GraphDoc;
    const oscAtt = [{ file: 'assets/0000000000000000-tone.wav', name: 'tone', role: 'reference' as const, description: 'warm pad' }];
    const outAtt = [{ file: 'assets/3f9a2c1be07d44aa-mock.png', name: 'mock-up', role: 'reference' as const, mime: 'image/png' }];
    g.nodes.find((n) => n.id === 'osc')!.attachments = oscAtt;
    g.nodes.find((n) => n.id === 'out')!.attachments = outAtt;
    const frozen = deepFreeze(g);
    const r = extractSubgraph(frozen, ['osc', 'env', 'out'], 'voice');
    expect(findNode(r.child, 'osc')!.attachments).toEqual(oscAtt);
    expect(findNode(r.child, 'env')!.attachments).toBeUndefined();
    expect(findNode(r.parent, 'out')!.attachments).toEqual(outAtt); // output nodes never move
    expect(findNode(r.parent, r.subgraphNodeId)!.attachments).toBeUndefined();
    expect(invariantProblems(r.child)).toEqual([]);
  });
});
