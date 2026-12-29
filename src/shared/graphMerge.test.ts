import { addNode, addPort, connect, createNode, disconnect, findNode, getEdges, moveNodes, movePort, normalizeGraph, removeNodes, removePort, renameNode, renamePort, updateNode } from './graph';
import { mergeGraph } from './graphMerge';
import { clone, danglingLinks, deepFreeze, invariantProblems, makeRng, mkGraph, mkNode, rawWire, type Rng } from './testHelpers';
import type { GraphDoc } from './types';
import { parseGraphYaml, serializeGraphYaml } from './yaml';

/** osc → filter → out, and a slider beside them. */
const base = (): GraphDoc =>
  deepFreeze(
    rawWire(
      mkGraph([mkNode('osc', 'audio/osc', ['freq'], ['signal']), mkNode('filter', 'audio/filter', ['in', 'cutoff'], ['out']), mkNode('out', 'audio/dac', ['in']), mkNode('knob', 'ui/slider', [], ['value'])], 'a synth'),
      ['osc.signal', 'filter.in'],
      ['filter.out', 'out.in'],
    ),
  );
const act = (id: string, action: string) => (g: GraphDoc) => updateNode(g, id, { action });
const wire = (from: [string, number], to: [string, number]) => (g: GraphDoc) => connect(g, { node: from[0], index: from[1] }, { node: to[0], index: to[1] });
const unwire = (from: [string, number], to: [string, number]) => (g: GraphDoc) => disconnect(g, { node: from[0], index: from[1] }, { node: to[0], index: to[1] });
const add = (id: string, type = 'ui/button') => (g: GraphDoc) => addNode(g, mkNode(id, type, ['a'], ['b']));
const drop = (...ids: string[]) => (g: GraphDoc) => removeNodes(g, ids);
const apply = (g: GraphDoc, ...edits: ((g: GraphDoc) => GraphDoc)[]) => deepFreeze(edits.reduce((acc, f) => f(acc), g));
const edges = (g: GraphDoc) => getEdges(g).map((e) => `${e.source.node}.${e.source.index}>${e.target.node}.${e.target.index}`).sort();
type Edit = (g: GraphDoc) => GraphDoc;
const merged = (mine: Edit[], theirs: Edit[], b = base()) => mergeGraph(b, apply(b, ...mine), apply(b, ...theirs));

describe('mergeGraph', () => {
  it('one side unchanged gives the other side exactly', () => {
    const b = base();
    const other = apply(b, act('osc', 'saw'), add('x'));
    expect(mergeGraph(b, b, other)).toBe(other);
    expect(mergeGraph(b, other, b)).toBe(other);
    expect(mergeGraph(b, clone(b), other)).toBe(other);
    expect(mergeGraph(b, other, clone(other))).toBe(other);
  });

  it('takes the changes of both sides: other nodes, other fields of one node, the description', () => {
    const g = merged([act('osc', 'a saw'), (x) => ({ ...x, description: 'mine' })], [act('filter', 'low pass'), (x) => updateNode(x, 'osc', { label: 'Osc' })])!;
    expect(findNode(g, 'osc')).toMatchObject({ action: 'a saw', label: 'Osc' });
    expect(findNode(g, 'filter')).toMatchObject({ action: 'low pass' });
    expect(g.description).toBe('mine');
    expect(edges(g)).toEqual(edges(base()));
  });

  it('the same change on both sides is no clash; a different one is', () => {
    expect(merged([act('osc', 'x'), act('knob', 'k')], [act('osc', 'x')])).not.toBeNull();
    expect(merged([act('osc', 'x')], [act('osc', 'y')])).toBeNull();
    expect(merged([(g) => ({ ...g, description: '1' })], [(g) => ({ ...g, description: '2' })])).toBeNull();
  });

  it('position and size: mine wins', () => {
    const g = merged([(x) => moveNodes(x, { osc: { x: 1, y: 1 } })], [(x) => moveNodes(x, { osc: { x: 9, y: 9 }, out: { x: 5, y: 5 } })])!;
    expect(findNode(g, 'osc')!.position).toEqual({ x: 1, y: 1 });
    expect(findNode(g, 'out')!.position).toEqual({ x: 5, y: 5 });
  });

  it('a node added between two others by the agent, a node added beside it by the user', () => {
    const g = merged([add('btn')], [add('echo', 'audio/echo'), unwire(['filter', 0], ['out', 0]), wire(['filter', 0], ['echo', 0]), wire(['echo', 0], ['out', 0])])!;
    expect(edges(g)).toEqual(['echo.0>out.0', 'filter.0>echo.0', 'osc.0>filter.0']);
    expect(findNode(g, 'btn')).toBeDefined();
    expect(invariantProblems(g, new Set())).toEqual([]);
  });

  it('wires are a set: both additions stay, a removal by either side counts', () => {
    const g = merged([wire(['knob', 0], ['filter', 1])], [wire(['knob', 0], ['osc', 0]), unwire(['osc', 0], ['filter', 0])])!;
    expect(edges(g)).toEqual(['filter.0>out.0', 'knob.0>filter.1', 'knob.0>osc.0']);
  });

  it('the order of wires comes from the side that changed it; two different orders clash', () => {
    const b = apply(base(), add('p'), add('q'), wire(['p', 0], ['out', 0]), wire(['q', 0], ['out', 0]));
    const order = (...links: string[]): Edit => (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'out' ? { ...n, inputs: [{ ...n.inputs[0], connection: links }] } : n)) });
    const g = merged([order('q.b', 'filter.out', 'p.b')], [act('osc', 'x')], b)!;
    expect(findNode(g, 'out')!.inputs[0].connection).toEqual(['q.b', 'filter.out', 'p.b']);
    const both = merged([order('q.b', 'filter.out', 'p.b')], [wire(['knob', 0], ['out', 0])], b)!;
    expect(findNode(both, 'out')!.inputs[0].connection).toEqual(['q.b', 'knob.value', 'filter.out', 'p.b']);
    expect(merged([order('q.b', 'filter.out', 'p.b')], [order('p.b', 'filter.out', 'q.b')], b)).toBeNull();
  });

  describe('a deleted node or port', () => {
    it('is gone when the other side left it alone, with its wires', () => {
      const g = merged([drop('filter')], [act('osc', 'x')])!;
      expect(g.nodes.map((n) => n.id)).toEqual(['osc', 'out', 'knob']);
      expect(edges(g)).toEqual([]);
      expect(danglingLinks(g)).toEqual([]);
    });
    it('also when the other side only removed a wire of it, or both deleted it', () => {
      expect(merged([drop('filter')], [unwire(['osc', 0], ['filter', 0])])!.nodes).toHaveLength(3);
      expect(merged([drop('filter'), act('osc', 'x')], [drop('filter')])!.nodes).toHaveLength(3);
      expect(merged([drop('filter')], [drop('osc')])!.nodes.map((n) => n.id)).toEqual(['out', 'knob']);
    });
    it.each([
      ['changed', act('filter', 'x')],
      ['moved', (g: GraphDoc) => moveNodes(g, { filter: { x: 3, y: 3 } })],
      ['wired', wire(['knob', 0], ['filter', 1])],
      ['given a port', (g: GraphDoc) => addPort(g, 'filter', 'input', 'res')],
      ['renamed', (g: GraphDoc) => renameNode(g, 'filter', 'lowpass')],
    ])('clashes when the other side %s it', (_what, edit) => {
      const result = merged([drop('filter')], [edit]);
      if (_what === 'renamed') expect(result!.nodes.map((n) => n.id)).toContain('lowpass'); // a rename is a delete and an add
      else expect(result).toBeNull();
      if (_what !== 'renamed') expect(merged([edit], [drop('filter')])).toBeNull();
    });
    it('ports go by name: a removed one clashes with a new wire or text on it, not with other changes', () => {
      const gone = (g: GraphDoc) => removePort(g, 'filter', 'input', 1);
      expect(merged([gone], [wire(['knob', 0], ['filter', 1])])).toBeNull();
      expect(merged([wire(['knob', 0], ['filter', 1])], [gone])).toBeNull();
      const g = merged([gone], [(x) => addPort(x, 'filter', 'input', 'res', 0), act('filter', 'x')])!;
      expect(findNode(g, 'filter')!.inputs.map((p) => p.name)).toEqual(['res', 'in']);
      expect(edges(g)).toContain('osc.0>filter.1');
    });
    it('a renamed port keeps its wire; wiring the old name on the other side clashes', () => {
      const rename = (g: GraphDoc) => renamePort(g, 'filter', 'input', 0, 'audio');
      const g = merged([rename], [act('osc', 'x')])!;
      expect(findNode(g, 'osc')!.outputs[0].connection).toEqual(['filter.audio']);
      expect(merged([rename], [wire(['knob', 0], ['filter', 0])])).toBeNull();
    });
  });

  it('both added the same id: the same node is one node, another one is a clash', () => {
    const g = merged([add('n'), wire(['knob', 0], ['n', 0]), (x) => moveNodes(x, { n: { x: 1, y: 2 } })], [add('n'), wire(['osc', 0], ['n', 0]), (x) => moveNodes(x, { n: { x: 8, y: 8 } })])!;
    expect(g.nodes.filter((n) => n.id === 'n')).toHaveLength(1);
    expect(findNode(g, 'n')!.position).toEqual({ x: 1, y: 2 });
    expect(edges(g)).toEqual(expect.arrayContaining(['knob.0>n.0', 'osc.0>n.0']));
    expect(merged([add('n')], [add('n', 'ui/label')])).toBeNull();
  });

  it('ports that cannot be told apart (unnamed, same name): fine while nobody changes the list, else a clash', () => {
    const b = apply(mkGraph([mkNode('mix', 'audio/mixer', ['', ''], ['']), mkNode('a', 't', [], ['o']), mkNode('b', 't', [], ['o'])]));
    const g = merged([wire(['a', 0], ['mix', 1])], [wire(['b', 0], ['mix', 0])], b)!;
    expect(edges(g)).toEqual(['a.0>mix.1', 'b.0>mix.0']);
    expect(merged([(x) => removePort(x, 'mix', 'input', 0)], [wire(['b', 0], ['mix', 1])], b)).toBeNull();
  });

  it('two port orders clash, one is taken', () => {
    const swap = (g: GraphDoc) => movePort(g, 'filter', 'input', 0, 1);
    expect(findNode(merged([swap], [act('filter', 'x')])!, 'filter')!.inputs.map((p) => p.name)).toEqual(['cutoff', 'in']);
  });

  it('unknown keys merge one by one; attachments as a whole', () => {
    const b = apply(mkGraph([mkNode('n', 't', [], [], { extra: { a: 1, b: 1, c: 1 } })]));
    const extra = (patch: Record<string, unknown>): Edit => (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n, extra: patch })) });
    expect(merged([extra({ a: 2, b: 1, c: 1 })], [extra({ a: 1, b: 1, d: 4 })], b)!.nodes[0].extra).toEqual({ a: 2, b: 1, d: 4 });
    expect(merged([extra({ a: 2, b: 1, c: 1 })], [extra({ a: 3, b: 1, c: 1 })], b)).toBeNull();
    const top = mergeGraph(b, { ...b, extra: { x: 1 } }, { ...b, extra: { y: 2 } })!;
    expect(top.extra).toEqual({ x: 1, y: 2 });
    const attach = (name: string): Edit => (g) => updateNode(g, 'n', { attachments: [{ file: 'assets/0123456789abcdef-a.png', name, role: 'reference' }] } as never);
    expect(merged([attach('one')], [attach('two')], b)).toBeNull();
    expect(merged([attach('one')], [(g) => ({ ...g, description: 'd' })], b)!.nodes[0].attachments).toHaveLength(1);
  });

  it('ids that are not unique cannot be merged by id', () => {
    const b = mkGraph([mkNode('a', 't'), mkNode('a', 't')]);
    expect(mergeGraph(b, { ...b, description: 'm' }, { ...b, nodes: [...b.nodes, mkNode('c', 't')] })).toBeNull();
  });

  it('a link that resolves nowhere is kept, and removed when one side removed it', () => {
    const b = apply(mkGraph([mkNode('n', 't', ['a']), mkNode('m', 't')]), (g) => ({ ...g, nodes: [{ ...g.nodes[0], inputs: [{ name: 'a', connection: ['ghost.out'] }] }, g.nodes[1]] }));
    expect(merged([act('n', 'x')], [act('m', 'y')], b)!.nodes[0].inputs[0].connection).toEqual(['ghost.out']);
    const clear: Edit = (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n, inputs: n.inputs.map((p) => ({ ...p, connection: [] })) })) });
    expect(merged([act('m', 'x')], [clear], b)!.nodes[0].inputs[0].connection).toEqual([]);
  });

  it('an error that neither side has: null, also when another one is gone; errors a side has already: merged', () => {
    const b = base();
    const [mine, theirs] = [apply(b, act('osc', 'x')), apply(b, act('out', 'y'))];
    const asked: string[] = [];
    const errors = (m: string[], t: string[], both: string[]) => (g: GraphDoc, version: string) => {
      asked.push(version);
      return g === mine ? m : g === theirs ? t : both;
    };
    expect(mergeGraph(b, mine, theirs, errors([], [], ['p']))).toBeNull();
    expect(mergeGraph(b, mine, theirs, errors(['p'], [], ['p']))).not.toBeNull();
    expect(mergeGraph(b, mine, theirs, errors(['p'], ['q'], ['p', 'q']))).not.toBeNull();
    expect(mergeGraph(b, mine, theirs, errors(['p', 'q'], ['q'], ['r']))).toBeNull();
    expect(new Set(asked)).toEqual(new Set(['merged', 'mine', 'theirs']));
  });
});

describe('mergeGraph with random edits', () => {
  const randomEdit = (rng: Rng, g: GraphDoc, tag: string, n: number): GraphDoc => {
    if (!g.nodes.length) return add(`${tag}${n}`)(g);
    const node = rng.pick(g.nodes);
    const peer = rng.pick(g.nodes);
    switch (rng.int(8)) {
      case 0:
        return addNode(g, createNode(rng.pick(['t1', 't2']), { function: '', approach: '', deliverables: '', preconditions: '', inputs: [{ name: 'a' }, { name: 'b' }], outputs: [{ name: 'o' }] }, { id: `${tag}${n}` }));
      case 1:
        return removeNodes(g, [node.id]);
      case 2:
        return updateNode(g, node.id, { action: `${tag}${n}` });
      case 3:
        return node.outputs.length && peer.inputs.length ? connect(g, { node: node.id, index: rng.int(node.outputs.length) }, { node: peer.id, index: rng.int(peer.inputs.length) }) : g;
      case 4: {
        const all = getEdges(g);
        if (!all.length) return g;
        const e = rng.pick(all);
        return disconnect(g, e.source, e.target);
      }
      case 5:
        return addPort(g, node.id, rng.pick(['input', 'output'] as const), `${tag}${n}`);
      case 6:
        return node.inputs.length > 1 ? movePort(g, node.id, 'input', 0, node.inputs.length - 1) : g;
      default:
        return moveNodes(g, { [node.id]: { x: n, y: tag.length } });
    }
  };
  const run = (rng: Rng, g: GraphDoc, tag: string, count: number) => {
    let out = g;
    for (let i = 0; i < count; i++) out = randomEdit(rng, out, tag, i);
    return deepFreeze(out);
  };
  const noPlace = (g: GraphDoc | null) => g && { ...g, nodes: g.nodes.map((n) => ({ ...n, position: undefined })) };

  it('the result is normalized, symmetric apart from positions, round-trips, and holds exactly both sides’ wire changes', () => {
    let done = 0;
    let clashes = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const rng = makeRng(seed);
      const b = run(rng, base(), 'b', 12);
      const [m, t] = [run(rng, b, 'm', 1 + rng.int(4)), run(rng, b, 't', 1 + rng.int(4))];
      const g = mergeGraph(b, m, t);
      expect(noPlace(mergeGraph(b, t, m)), `seed ${seed}`).toEqual(noPlace(g));
      if (!g) {
        clashes++;
        continue;
      }
      done++;
      expect(normalizeGraph(g), `seed ${seed}`).toBe(g);
      expect(invariantProblems(g, new Set()), `seed ${seed}`).toEqual([]);
      expect(parseGraphYaml(serializeGraphYaml(g)).value, `seed ${seed}`).toEqual(parseGraphYaml(serializeGraphYaml(clone(g))).value);
      const names = (x: GraphDoc) => getEdges(x).map((e) => `${e.source.node}.${findNode(x, e.source.node)!.outputs[e.source.index].name}>${e.target.node}.${findNode(x, e.target.node)!.inputs[e.target.index].name}`);
      const [bw, mw, tw] = [b, m, t].map((x) => new Set(names(x)));
      const want = [...new Set([...mw, ...tw])].filter((w) => !bw.has(w) || (mw.has(w) && tw.has(w)));
      expect(names(g).sort(), `seed ${seed}`).toEqual(want.sort());
      for (const n of m.nodes) if (!findNode(b, n.id)) expect(findNode(g, n.id), `seed ${seed}`).toBeDefined();
      for (const n of t.nodes) if (!findNode(b, n.id)) expect(findNode(g, n.id), `seed ${seed}`).toBeDefined();
    }
    expect(done).toBeGreaterThan(150);
    expect(clashes).toBeGreaterThan(20);
  });
});
