import { copyNodes, getEdges, normalizeGraph, pasteNodes, type ClipboardData } from './graph';
import { isClipboardData } from './graphClipboard';
import { parseGraphYaml, serializeGraphYaml } from './yaml';
import type { GraphDoc } from './types';
import { clone, cpuMs, deepFreeze, invariantProblems, makeRng, mkGraph, mkNode, rawWire } from './testHelpers';

function fixture(): GraphDoc {
  const g = mkGraph([
    mkNode('slider1', 'ui/slider', ['min'], ['value', 'element'], { position: { x: 10, y: 20 }, action: 'Freq', extra: { color: 'red' } }),
    mkNode('osc1', 'audio/oscillator', ['frequency'], ['signal'], { position: { x: 100, y: 20 } }),
    mkNode('dac1', 'audio/dac', ['left', ''], [], { position: { x: 200, y: 20 } }),
    mkNode('out1', 'output', ['content'], []),
  ]);
  rawWire(g, ['slider1.value', 'osc1.frequency'], ['slider1.element', 'out1.content'], ['osc1.signal', 'dac1.left'], ['osc1.signal', 'dac1.#1']);
  return deepFreeze(g);
}

describe('copyNodes', () => {
  it('copies the selected nodes in graph order', () => {
    const clip = copyNodes(fixture(), ['osc1', 'slider1']);
    expect(clip.vibegraphClipboard).toBe(1);
    expect(clip.nodes.map((n) => n.id)).toEqual(['slider1', 'osc1']);
  });

  it('keeps internal links and drops links to nodes outside the selection', () => {
    const clip = copyNodes(fixture(), ['slider1', 'osc1']);
    expect(clip.nodes[0].outputs[0].connection).toEqual(['osc1.frequency']);
    expect(clip.nodes[0].outputs[1].connection).toEqual([]);
    expect(clip.nodes[1].inputs[0].connection).toEqual(['slider1.value']);
    expect(clip.nodes[1].outputs[0].connection).toEqual([]);
  });

  it('deep-copies (mutating the clipboard does not touch the graph)', () => {
    const g = fixture();
    const clip = copyNodes(g, ['slider1']);
    clip.nodes[0].inputs[0].name = 'changed';
    (clip.nodes[0].extra as Record<string, unknown>).color = 'blue';
    expect(g.nodes[0].inputs[0].name).toBe('min');
    expect(g.nodes[0].extra).toEqual({ color: 'red' });
  });

  it('is JSON-serializable and survives a JSON round-trip', () => {
    const clip = copyNodes(fixture(), ['slider1', 'osc1', 'dac1']);
    expect(JSON.parse(JSON.stringify(clip))).toEqual(clip);
  });

  it('ignores unknown ids and handles an empty selection', () => {
    expect(copyNodes(fixture(), ['nope']).nodes).toEqual([]);
    expect(copyNodes(fixture(), []).nodes).toEqual([]);
  });

  it('drops dangling links, even when they name a selected node (a paste must not multiply broken links)', () => {
    const g = clone(fixture());
    g.nodes[0].inputs[0].connection.push('osc1.gone', 'osc1.#9', 'garbage');
    const clip = copyNodes(deepFreeze(g), ['slider1', 'osc1']);
    expect(clip.nodes[0].inputs[0].connection).toEqual([]);
    expect(clip.nodes[0].outputs[0].connection).toEqual(['osc1.frequency']);
  });
});

describe('pasteNodes', () => {
  it('pastes with fresh ids, rewritten internal links and offset positions', () => {
    const g = fixture();
    const clip = copyNodes(g, ['slider1', 'osc1']);
    const { graph, ids } = pasteNodes(g, clip, { x: 50, y: 60 });
    expect(ids).toEqual(['slider2', 'osc2']);
    expect(graph.nodes.map((n) => n.id)).toEqual(['slider1', 'osc1', 'dac1', 'out1', 'slider2', 'osc2']);
    const s2 = graph.nodes[4];
    const o2 = graph.nodes[5];
    expect(s2.position).toEqual({ x: 60, y: 80 });
    expect(o2.position).toEqual({ x: 150, y: 80 });
    expect(s2.outputs[0].connection).toEqual(['osc2.frequency']);
    expect(o2.inputs[0].connection).toEqual(['slider2.value']);
    expect(s2.action).toBe('Freq');
    expect(s2.extra).toEqual({ color: 'red' });
    expect(invariantProblems(graph, new Set())).toEqual([]);
    expect(getEdges(graph).map((e) => e.id)).toContain('slider2.0->osc2.0');
  });

  it('keeps #index links on unnamed ports', () => {
    const g = fixture();
    const { graph } = pasteNodes(g, copyNodes(g, ['osc1', 'dac1']), { x: 0, y: 0 });
    expect(graph.nodes.find((n) => n.id === 'osc2')!.outputs[0].connection).toEqual(['dac2.left', 'dac2.#1']);
    expect(invariantProblems(graph, new Set())).toEqual([]);
  });

  it('numbers ids from the base without trailing digits and avoids every existing id', () => {
    const g = mkGraph([mkNode('slider1', 't'), mkNode('slider2', 't'), mkNode('x9', 't')]);
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [mkNode('slider7', 't'), mkNode('slider1', 't'), mkNode('x9', 't')] };
    const { ids } = pasteNodes(g, clip, { x: 0, y: 0 });
    expect(ids).toEqual(['slider3', 'slider4', 'x1']);
  });

  it('into an empty graph', () => {
    const clip = copyNodes(fixture(), ['osc1']);
    const { graph, ids } = pasteNodes(mkGraph([]), clip, { x: 0, y: 0 });
    expect(ids).toEqual(['osc1']);
    expect(graph.nodes[0].position).toEqual({ x: 100, y: 20 });
  });

  it('pasting twice yields distinct ids', () => {
    const g = fixture();
    const clip = copyNodes(g, ['slider1', 'osc1']);
    const once = pasteNodes(g, clip, { x: 10, y: 10 });
    const twice = pasteNodes(once.graph, clip, { x: 20, y: 20 });
    expect(twice.ids).toEqual(['slider3', 'osc3']);
    expect(new Set(twice.graph.nodes.map((n) => n.id)).size).toBe(twice.graph.nodes.length);
    expect(invariantProblems(twice.graph, new Set())).toEqual([]);
  });

  it('treats a missing position as the origin', () => {
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [mkNode('a', 't')] };
    expect(pasteNodes(mkGraph([]), clip, { x: 5, y: 7 }).graph.nodes[0].position).toEqual({ x: 5, y: 7 });
  });

  it('drops links to nodes that are not in the clipboard (hand-written clipboard data)', () => {
    const n = mkNode('a1', 't', ['in'], []);
    n.inputs[0].connection = ['ghost.out', 'garbage', 'b1.out'];
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [n, mkNode('b1', 't', [], ['out'])] };
    const { graph } = pasteNodes(mkGraph([]), clip, { x: 0, y: 0 });
    expect(graph.nodes[0].inputs[0].connection).toEqual(['b1.out']);
    expect(graph.nodes[1].outputs[0].connection).toEqual(['a1.in']); // back-link completed
  });

  it('ignores malformed clipboard payloads', () => {
    const g = fixture();
    for (const bad of [null, undefined, 42, 'text', {}, { vibegraphClipboard: 2, nodes: [] }, { vibegraphClipboard: 1, nodes: 'x' }]) {
      const r = pasteNodes(g, bad as unknown as ClipboardData, { x: 0, y: 0 });
      expect(r.graph).toBe(g);
      expect(r.ids).toEqual([]);
    }
  });

  it('skips entries without a string id and coerces the rest like the YAML reader (see coerce.ts)', () => {
    const clip = {
      vibegraphClipboard: 1,
      nodes: [
        null,
        5,
        { type: 'no id' },
        { id: 7 },
        { id: 'ok1', label: 5, extra: 'not a map', size: { width: 'x' }, position: 'bad', inputs: [{ name: 3, connection: ['x.y', 7] }, 'bare', ['list']], outputs: 'nope' },
      ],
    } as unknown as ClipboardData;
    const { graph, ids } = pasteNodes(mkGraph([]), clip, { x: 4, y: 2 });
    expect(ids).toEqual(['ok1']);
    expect(graph.nodes[0]).toEqual({
      id: 'ok1',
      type: '',
      action: '',
      label: '5',
      position: { x: 4, y: 2 },
      inputs: [
        { name: '3', connection: [] },
        { name: 'bare', connection: [] },
      ],
      outputs: [],
    });
    expect(parseGraphYaml(serializeGraphYaml(graph)).value).toEqual(graph);
  });

  it('drops pasted links that do not resolve among the pasted nodes (unknown port / wrong direction)', () => {
    const a = mkNode('a1', 't', ['in'], ['out']);
    a.inputs[0].connection = ['b1.nope', 'b1.out', 'b1.in', 'a1.out'];
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [a, mkNode('b1', 't', ['in'], ['out'])] };
    const { graph } = pasteNodes(mkGraph([]), clip, { x: 0, y: 0 });
    expect(graph.nodes[0].inputs[0].connection).toEqual(['b1.out', 'a1.out']);
    expect(invariantProblems(graph, new Set())).toEqual([]);
    expect(normalizeGraph(graph)).toBe(graph);
  });

  it('respells hand-written links canonically', () => {
    const a = mkNode('a1', 't', ['in'], []);
    a.inputs[0].connection = ['b1.#0'];
    const { graph } = pasteNodes(mkGraph([]), { vibegraphClipboard: 1, nodes: [a, mkNode('b1', 't', [], ['out'])] }, { x: 0, y: 0 });
    expect(graph.nodes[0].inputs[0].connection).toEqual(['b1.out']);
    expect(normalizeGraph(graph)).toBe(graph);
  });

  it('dangling links in the target graph that name a pasted id become real, canonical wires', () => {
    const g = mkGraph([mkNode('x', 't', ['i'], [])]);
    g.nodes[0].inputs[0].connection.push('osc1.#0');
    const { graph } = pasteNodes(deepFreeze(g), { vibegraphClipboard: 1, nodes: [mkNode('osc1', 't', [], ['signal'])] }, { x: 0, y: 0 });
    expect(graph.nodes[0].inputs[0].connection).toEqual(['osc1.signal']);
    expect(graph.nodes[1].outputs[0].connection).toEqual(['x.i']);
    expect(normalizeGraph(graph)).toBe(graph);
  });

  it('ignores a non-finite offset component', () => {
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [mkNode('a', 't', [], [], { position: { x: 1, y: 2 } })] };
    expect(pasteNodes(mkGraph([]), clip, { x: Number.NaN, y: 3 }).graph.nodes[0].position).toEqual({ x: 1, y: 5 });
  });

  it('sanitizes invalid ids into valid ones', () => {
    const clip: ClipboardData = { vibegraphClipboard: 1, nodes: [mkNode('1 bad.id', 't'), mkNode('', 't')] };
    const { ids } = pasteNodes(mkGraph([]), clip, { x: 0, y: 0 });
    expect(ids).toEqual(['n1_bad_id1', 'node1']);
  });

  it('an empty clipboard is a no-op', () => {
    const g = fixture();
    expect(pasteNodes(g, { vibegraphClipboard: 1, nodes: [] }, { x: 0, y: 0 }).graph).toBe(g);
  });

  it('pasted graphs serialize and parse back identically', () => {
    const g = fixture();
    const { graph } = pasteNodes(g, copyNodes(g, ['slider1', 'osc1', 'dac1']), { x: 1, y: 2 });
    expect(parseGraphYaml(serializeGraphYaml(graph)).value).toEqual(graph);
  });
});

describe('paste performance', () => {
  it('pastes 50 wired nodes into a 2000-node graph quickly (one settle pass, not one per node)', () => {
    const rng = makeRng(5);
    const n = 2000;
    const g = mkGraph(Array.from({ length: n }, (_, i) => mkNode(`n${i}`, 't', ['a', 'b'], ['x', 'y'])));
    for (let w = 0; w < 5000; w++) {
      try {
        rawWire(g, [`n${rng.int(n)}.${rng.pick(['x', 'y'])}`, `n${rng.int(n)}.${rng.pick(['a', 'b'])}`]);
      } catch {
        /* duplicates are fine */
      }
    }
    const clip = copyNodes(g, Array.from({ length: 50 }, (_, i) => `n${i}`));
    // best of 5 on this thread's CPU clock (after a JIT warm-up): a loaded machine does not fail it
    const { ms, result } = cpuMs(() => pasteNodes(g, clip, { x: 1, y: 1 }));
    expect(result.ids).toHaveLength(50);
    expect(ms).toBeLessThan(150); // ≈ 15 ms measured
  });
});

describe('isClipboardData', () => {
  it('recognizes payloads', () => {
    expect(isClipboardData({ vibegraphClipboard: 1, nodes: [] })).toBe(true);
    expect(isClipboardData({ vibegraphClipboard: 1 })).toBe(false);
    expect(isClipboardData([])).toBe(false);
  });
});

describe('copy / paste carries attachments (by reference: the same asset files)', () => {
  const ATT = [
    { file: 'assets/3f9a2c1be07d44aa-layout.sketch.png', name: 'layout', role: 'reference' as const, mime: 'image/png', description: 'two knobs', extra: { strokes: 3 } },
    { file: 'assets/0000000000000000-beat.wav', name: 'beat', role: 'embed' as const },
  ];
  const withAtt = () => {
    const g = clone(fixture());
    g.nodes[0].attachments = clone(ATT);
    return deepFreeze(g);
  };

  it('copyNodes includes the attachments as fresh data', () => {
    const g = withAtt();
    const clip = copyNodes(g, ['slider1']);
    expect(clip.nodes[0].attachments).toEqual(ATT);
    expect(clip.nodes[0].attachments).not.toBe(g.nodes[0].attachments);
    clip.nodes[0].attachments![0].name = 'changed';
    expect(g.nodes[0].attachments![0].name).toBe('layout');
  });

  it('pasteNodes (duplicate) keeps them on the new node, pointing at the same files', () => {
    const g = withAtt();
    const { graph, ids } = pasteNodes(g, copyNodes(g, ['slider1', 'osc1']), { x: 50, y: 50 });
    const pasted = graph.nodes.find((n) => n.id === ids[0])!;
    expect(pasted.attachments).toEqual(ATT);
    expect(graph.nodes.find((n) => n.id === ids[1])!.attachments).toBeUndefined();
    expect(graph.nodes[0].attachments).toBe(g.nodes[0].attachments);
  });

  it('a pasted payload is untrusted: attachments are coerced (junk dropped, names derived, roles normalized)', () => {
    const clip = { vibegraphClipboard: 1, nodes: [{ id: 'n1', type: 't', attachments: ['assets/3f9a2c1be07d44aa-a.png', { file: 'x', role: 'weird' }, { name: 'no file' }, 7] }] } as unknown as ClipboardData;
    const { graph, ids } = pasteNodes(fixture(), clip, { x: 0, y: 0 });
    expect(graph.nodes.find((n) => n.id === ids[0])!.attachments).toEqual([
      { file: 'assets/3f9a2c1be07d44aa-a.png', name: 'a.png', role: 'reference' },
      { file: 'x', name: 'x', role: 'reference' },
      { file: '7', name: '7', role: 'reference' },
    ]);
  });

  it('survives the YAML clipboard form (serialize → parse)', () => {
    const clip = copyNodes(withAtt(), ['slider1']);
    const text = serializeGraphYaml({ description: '', nodes: clip.nodes });
    expect(parseGraphYaml(text).value.nodes[0].attachments).toEqual(ATT);
  });
});
