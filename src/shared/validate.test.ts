import {
  findSubgraphCycles,
  graphUsers,
  typesUsedBy,
  validateGraph,
  validateNodeType,
  validateProject,
} from './validate';
import type { AssetInfo, Attachment, Diagnostic, GraphDoc, GraphNode, NodeTypeDef, ProjectContext } from './types';
import { clone, cpuMs, makeRng, mkGraph, mkNode, rawWire } from './testHelpers';

function def(inputs: string[], outputs: string[], fn = 'Does a thing.'): NodeTypeDef {
  return {
    function: fn,
    approach: '',
    deliverables: '',
    preconditions: '',
    inputs: inputs.map((name) => ({ name })),
    outputs: outputs.map((name) => ({ name })),
  };
}

const TYPES: Record<string, NodeTypeDef> = {
  'ui/slider': def(['min', 'max'], ['value', 'element']),
  'ui/label': def(['text'], ['element']),
  'audio/oscillator': def(['frequency'], ['signal']),
  output: def(['content', 'title'], []),
  freeform: def([], []),
  comment: def([], []),
  subgraph: def([], []),
  'graph-input': def([], ['in']),
  'graph-output': def(['out'], []),
};

/** slider1.element → app.content, both with actions. */
function mainGraph(): GraphDoc {
  const g = mkGraph([
    mkNode('slider1', 'ui/slider', ['min', 'max'], ['value', 'element'], { action: 'A slider' }),
    mkNode('app', 'output', ['content', 'title'], [], { action: 'The app' }),
  ]);
  return rawWire(g, ['slider1.element', 'app.content']);
}

/** `main: null` → a context without a main graph. */
function ctx(graphs: Record<string, GraphDoc>, main: string | null = 'main', nodeTypes = TYPES): ProjectContext {
  return { graphs, nodeTypes, main: main ?? undefined };
}

function run(graph: GraphDoc, extraGraphs: Record<string, GraphDoc> = {}, name = 'main'): Diagnostic[] {
  return validateGraph(graph, name, ctx({ [name]: graph, ...extraGraphs }));
}

const codes = (ds: Diagnostic[]) => ds.map((d) => d.code);
const only = (ds: Diagnostic[], code: string) => ds.filter((d) => d.code === code);

describe('a clean project', () => {
  it('has no diagnostics', () => {
    expect(validateProject(ctx({ main: mainGraph() }))).toEqual([]);
  });
});

describe('node checks', () => {
  it('duplicate-node-id (error) on every repeated occurrence', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('slider1', 'ui/label', ['text'], ['element'], { action: 'x' }), mkNode('slider1', 'ui/label', [], [], { action: 'y' }));
    const ds = only(run(g), 'duplicate-node-id');
    expect(ds).toHaveLength(2);
    expect(ds[0]).toMatchObject({ severity: 'error', source: 'validator', graph: 'main', node: 'slider1' });
    expect(ds[0].id).not.toBe(ds[1].id);
    expect(only(run(mainGraph()), 'duplicate-node-id')).toEqual([]);
  });

  it('invalid-node-id (error)', () => {
    for (const id of ['1a', '', 'a.b', 'has space', 'ü']) {
      const g = mainGraph();
      g.nodes.push(mkNode(id, 'ui/label', [], [], { action: 'x' }));
      const ds = only(run(g), 'invalid-node-id');
      expect(ds).toHaveLength(1);
      expect(ds[0].severity).toBe('error');
    }
  });

  it('missing-type (error) and no unknown-type for the same node', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('x', '', [], [], { action: 'a' }), mkNode('y', '   ', [], [], { action: 'a' }));
    const ds = run(g);
    expect(only(ds, 'missing-type').map((d) => d.node)).toEqual(['x', 'y']);
    expect(only(ds, 'unknown-type')).toEqual([]);
  });

  it('unknown-type (error)', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('x', 'audio/nope', [], [], { action: 'a' }));
    const ds = only(run(g), 'unknown-type');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'error', node: 'x' });
    expect(ds[0].message).toContain('audio/nope');
  });

  it('special types are always known, even without a definition file', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('c', 'comment', [], [], { action: 'note' }), mkNode('ff', 'freeform', [], [], { function: 'f' }));
    const ds = validateGraph(g, 'main', ctx({ main: g }, 'main', { 'ui/slider': TYPES['ui/slider'] }));
    expect(only(ds, 'unknown-type')).toEqual([]);
  });

  it('does not look up types on the prototype chain', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('x', 'constructor', [], [], { action: 'a' }), mkNode('y', '__proto__', [], [], { action: 'a' }));
    expect(only(run(g), 'unknown-type').map((d) => d.node)).toEqual(['x', 'y']);
  });
});

describe('link checks', () => {
  it('malformed-link (error) with port location', () => {
    const g = mainGraph();
    g.nodes[0].inputs[1].connection.push('garbage');
    const ds = only(run(g), 'malformed-link');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'error', node: 'slider1', port: { side: 'input', index: 1, name: 'max' } });
  });

  it('dangling-link (error): unknown node and unknown port', () => {
    const g = mainGraph();
    g.nodes[0].inputs[0].connection.push('ghost.value', 'app.nope', 'app.#7');
    const ds = only(run(g), 'dangling-link');
    expect(ds).toHaveLength(3);
    expect(ds.every((d) => d.severity === 'error' && d.node === 'slider1')).toBe(true);
    expect(ds[0].message).toContain('ghost');
    expect(new Set(ds.map((d) => d.id)).size).toBe(3);
  });

  it('wrong-direction (error): input → input and output → output', () => {
    const g = mainGraph();
    g.nodes[0].inputs[0].connection.push('app.title'); // input linking to an input
    g.nodes[0].outputs[0].connection.push('slider1.element'); // output linking to an output
    const ds = only(run(g), 'wrong-direction');
    expect(ds.map((d) => d.port)).toEqual([
      { side: 'input', index: 0, name: 'min' },
      { side: 'output', index: 0, name: 'value' },
    ]);
    expect(only(run(g), 'dangling-link')).toEqual([]);
  });

  it('asymmetric-link (warning) on the side that lists the wire', () => {
    const g = mainGraph();
    g.nodes[1].inputs[1].connection.push('slider1.value');
    const ds = only(run(g), 'asymmetric-link');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'warning', node: 'app', port: { side: 'input', index: 1, name: 'title' } });
    expect(only(run(mainGraph()), 'asymmetric-link')).toEqual([]);
  });

  it('accepts #index links and self-loops', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('u', 'ui/label', [''], [''], { action: 'x' }));
    rawWire(g, ['u.#0', 'u.#0'], ['slider1.value', 'u.#0']);
    expect(run(g)).toEqual([]);
  });

  it('duplicate-port-name (error) on the later port only; empty names and other sides are fine', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('x', 'ui/label', ['a', 'a', '', '', 'b'], ['a', 'b'], { action: 'x' }));
    const ds = only(run(g), 'duplicate-port-name');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'error', node: 'x', port: { side: 'input', index: 1, name: 'a' } });
  });
});

describe('subgraph checks', () => {
  const voice = () =>
    rawWire(
      mkGraph([
        mkNode('freq', 'graph-input', [], ['frequency'], { action: 'Pitch' }),
        mkNode('osc', 'audio/oscillator', ['frequency'], ['signal'], { action: 'Sine' }),
        mkNode('sig', 'graph-output', ['signal'], [], { action: 'Audio out' }),
      ]),
      ['freq.frequency', 'osc.frequency'],
      ['osc.signal', 'sig.signal'],
    );
  const caller = (target: string | undefined, inputs = ['frequency'], outputs = ['signal']) => {
    const g = mainGraph();
    g.nodes.push(mkNode('v1', 'subgraph', inputs, outputs, target === undefined ? { action: '' } : { graph: target }));
    return g;
  };

  it('a correct subgraph call has no diagnostics', () => {
    expect(validateProject(ctx({ main: caller('voice'), voice: voice() }))).toEqual([]);
  });

  it('subgraph-missing-graph (error)', () => {
    for (const target of [undefined, '', '  ']) {
      const ds = only(run(caller(target), { voice: voice() }), 'subgraph-missing-graph');
      expect(ds).toHaveLength(1);
      expect(ds[0]).toMatchObject({ severity: 'error', node: 'v1' });
    }
  });

  it('subgraph-unknown-graph (error)', () => {
    const ds = run(caller('nope'), { voice: voice() });
    expect(only(ds, 'subgraph-unknown-graph')).toHaveLength(1);
    expect(only(ds, 'subgraph-port-mismatch')).toEqual([]);
  });

  it('subgraph-port-mismatch (warning): names, order and count', () => {
    for (const [ins, outs] of [
      [['frequency', 'gate'], ['signal']],
      [[], ['signal']],
      [['frequency'], ['out']],
      [['frequency'], []],
    ] as [string[], string[]][]) {
      const ds = only(run(caller('voice', ins, outs), { voice: voice() }), 'subgraph-port-mismatch');
      expect(ds).toHaveLength(1);
      expect(ds[0]).toMatchObject({ severity: 'warning', node: 'v1' });
    }
  });

  it('subgraph-recursion (error): self call', () => {
    const g = caller('main', [], []);
    const ds = only(run(g), 'subgraph-recursion');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'error', graph: 'main', node: 'v1' });
  });

  it('subgraph-recursion (error): 2-cycle and 3-cycle, reported in every graph of the cycle', () => {
    const call = (id: string, target: string) => mkGraph([mkNode(id, 'subgraph', [], [], { graph: target, action: '' })]);
    const two = ctx({ main: mainGraph(), a: call('toB', 'b'), b: call('toA', 'a') });
    expect(only(validateProject(two), 'subgraph-recursion').map((d) => `${d.graph}:${d.node}`)).toEqual(['a:toB', 'b:toA']);
    const three = ctx({ main: mainGraph(), a: call('toB', 'b'), b: call('toC', 'c'), c: call('toA', 'a') });
    expect(only(validateProject(three), 'subgraph-recursion').map((d) => d.graph)).toEqual(['a', 'b', 'c']);
  });

  it('no recursion for a diamond (DAG)', () => {
    const call = (...targets: string[]) => mkGraph(targets.map((t, i) => mkNode(`s${i}`, 'subgraph', [], [], { graph: t })));
    const c = ctx({ main: mainGraph(), a: call('b', 'c'), b: call('d'), c: call('d'), d: mkGraph([]) });
    expect(only(validateProject(c), 'subgraph-recursion')).toEqual([]);
  });

  it('calling a graph that is itself recursive is flagged only inside the cycle', () => {
    const call = (id: string, target: string) => mkGraph([mkNode(id, 'subgraph', [], [], { graph: target })]);
    const c = ctx({ main: mainGraph(), top: call('toA', 'a'), a: call('toA', 'a') });
    expect(only(validateProject(c), 'subgraph-recursion').map((d) => d.graph)).toEqual(['a']);
  });

  it('graph-port-unnamed (warning)', () => {
    const g = voice();
    g.nodes[0].outputs[0].name = '';
    g.nodes[2].inputs = [];
    const ds = only(run(g, {}, 'voice'), 'graph-port-unnamed');
    expect(ds.map((d) => d.node)).toEqual(['freq', 'sig']);
    expect(ds[0].severity).toBe('warning');
    expect(only(run(voice(), {}, 'voice'), 'graph-port-unnamed')).toEqual([]);
  });

  it('graph-port-duplicate (error) per side', () => {
    const g = voice();
    g.nodes.push(mkNode('freq2', 'graph-input', [], ['frequency'], { action: 'x' }), mkNode('sig2', 'graph-output', ['frequency'], [], { action: 'x' }));
    const ds = only(run(g, {}, 'voice'), 'graph-port-duplicate');
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ severity: 'error', node: 'freq2' });
  });

  it('output-in-subgraph (warning) only for graphs used as a subgraph', () => {
    const inner = voice();
    inner.nodes.push(mkNode('app', 'output', ['content'], [], { action: 'x' }));
    const used = validateProject(ctx({ main: caller('voice'), voice: inner }));
    expect(only(used, 'output-in-subgraph')).toEqual([expect.objectContaining({ graph: 'voice', node: 'app', severity: 'warning' })]);
    const unused = validateProject(ctx({ main: mainGraph(), voice: inner }));
    expect(only(unused, 'output-in-subgraph')).toEqual([]);
  });
});

describe('special node checks', () => {
  it('freeform-empty (warning)', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('ff1', 'freeform', [], [], { function: '  ' }), mkNode('ff2', 'freeform', [], []), mkNode('ff3', 'freeform', [], [], { function: 'Does x' }));
    const ds = only(run(g), 'freeform-empty');
    expect(ds.map((d) => d.node)).toEqual(['ff1', 'ff2']);
    expect(ds[0].severity).toBe('warning');
  });

  it('empty-action (info) for regular nodes only', () => {
    const g = mainGraph();
    g.nodes.push(
      mkNode('lbl', 'ui/label', [], [], { action: ' \n ' }),
      mkNode('c', 'comment', [], []),
      mkNode('ff', 'freeform', [], [], { function: 'f' }),
      mkNode('gi', 'graph-input', [], ['x']),
      mkNode('go', 'graph-output', ['y'], []),
      mkNode('s', 'subgraph', [], [], { graph: 'main' }),
    );
    const ds = only(run(g), 'empty-action');
    expect(ds.map((d) => d.node)).toEqual(['lbl']);
    expect(ds[0].severity).toBe('info');
  });

  it('no-output (warning) only for the main graph', () => {
    const g = mkGraph([mkNode('l', 'ui/label', [], [], { action: 'x' })]);
    expect(only(run(g), 'no-output')).toEqual([expect.objectContaining({ severity: 'warning', graph: 'main' })]);
    expect(only(run(g, { main: mainGraph() }, 'other'), 'no-output')).toEqual([]);
    expect(only(validateGraph(g, 'main', ctx({ main: g }, null)), 'no-output')).toEqual([]);
  });

  it('multiple-outputs (warning) on each extra output node', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('app2', 'output', ['content'], [], { action: 'x' }), mkNode('app3', 'output', ['content'], [], { action: 'x' }));
    const ds = only(run(g), 'multiple-outputs');
    expect(ds.map((d) => d.node)).toEqual(['app2', 'app3']);
    expect(ds[0].severity).toBe('warning');
  });

  it('unconnected-output-node (warning)', () => {
    const g = mainGraph();
    g.nodes[0].outputs[1].connection = [];
    g.nodes[1].inputs[0].connection = [];
    expect(only(run(g), 'unconnected-output-node')).toEqual([expect.objectContaining({ severity: 'warning', node: 'app' })]);
    expect(only(run(mainGraph()), 'unconnected-output-node')).toEqual([]);
  });

  it('an incoming wire listed on one side only still counts as connected', () => {
    const g = mainGraph();
    g.nodes[1].inputs[0].connection = [];
    expect(only(run(g), 'unconnected-output-node')).toEqual([]);
  });
});

describe('validateNodeType', () => {
  it('a good definition has no diagnostics', () => {
    expect(validateNodeType(def(['a'], ['b']), 'ui/thing')).toEqual([]);
  });

  it('node-type-no-function (warning)', () => {
    const ds = validateNodeType(def([], [], ' '), 'audio/x');
    expect(ds).toEqual([expect.objectContaining({ code: 'node-type-no-function', severity: 'warning', nodeType: 'audio/x', source: 'validator' })]);
  });

  it('node-type-duplicate-port (error) per side, ignoring empty names', () => {
    const ds = validateNodeType(def(['a', 'a', '', ''], ['a']), 'x');
    expect(ds).toEqual([expect.objectContaining({ code: 'node-type-duplicate-port', severity: 'error', port: { side: 'input', index: 1, name: 'a' } })]);
  });

  it('invalid-name (error)', () => {
    for (const name of ['', 'a//b', '../x', 'has space', 'ü']) {
      expect(codes(validateNodeType(def([], []), name))).toEqual(['invalid-name']);
    }
  });

  it('tolerates missing optional ports', () => {
    expect(validateNodeType({ function: 'f', approach: '', deliverables: '', preconditions: '' }, 'x')).toEqual([]);
  });
});

describe('validateProject', () => {
  it('missing-main (error)', () => {
    const ds = validateProject(ctx({ other: mainGraph() }, 'main'));
    expect(only(ds, 'missing-main')).toEqual([expect.objectContaining({ severity: 'error', source: 'validator' })]);
    expect(only(validateProject(ctx({ main: mainGraph() })), 'missing-main')).toEqual([]);
    expect(only(validateProject(ctx({ other: mainGraph() }, null)), 'missing-main')).toEqual([]);
  });

  it('invalid-name (error) for graphs', () => {
    const ds = validateProject(ctx({ main: mainGraph(), 'bad name': mainGraph() }));
    expect(only(ds, 'invalid-name')).toEqual([expect.objectContaining({ graph: 'bad name', severity: 'error' })]);
  });

  it('includes node type diagnostics', () => {
    const types = { ...TYPES, 'x/empty': def([], [], '') };
    const ds = validateProject(ctx({ main: mainGraph() }, 'main', types));
    expect(ds).toEqual([expect.objectContaining({ code: 'node-type-no-function', nodeType: 'x/empty' })]);
  });

  it('sorts: errors first, then warnings, then info; then by graph / node type; then node', () => {
    const g = mainGraph();
    g.nodes.push(mkNode('zz', 'ui/label', [], [], { action: '' }), mkNode('aa', 'nope', [], [], { action: 'x' }));
    const b = clone(g);
    b.nodes.push(mkNode('bb', 'freeform', [], []));
    const types = { ...TYPES, 'a/type': def(['p', 'p'], []) };
    const ds = validateProject(ctx({ main: g, b }, 'main', types));
    const rank = { error: 0, warning: 1, info: 2 };
    for (let i = 1; i < ds.length; i++) {
      const [p, c] = [ds[i - 1], ds[i]];
      expect(rank[p.severity]).toBeLessThanOrEqual(rank[c.severity]);
      if (p.severity === c.severity) {
        const pk = p.graph ?? p.nodeType ?? '';
        const ck = c.graph ?? c.nodeType ?? '';
        expect(pk <= ck).toBe(true);
        if (pk === ck) expect((p.node ?? '') <= (c.node ?? '')).toBe(true);
      }
    }
    expect(ds[0].severity).toBe('error');
    expect(ds[ds.length - 1].severity).toBe('info');
  });

  it('ids are deterministic, unique and follow validator:<code>:<where>:<node>:<side><index>', () => {
    const g = mainGraph();
    g.nodes[0].inputs[0].connection.push('ghost.a', 'ghost.b');
    g.nodes.push(mkNode('x', 'nope', [], [], { action: 'a' }));
    const c = ctx({ main: g, b: clone(g) });
    const a = validateProject(c);
    const b = validateProject(c);
    expect(a).toEqual(b);
    expect(new Set(a.map((d) => d.id)).size).toBe(a.length);
    expect(a.map((d) => d.id)).toContain('validator:unknown-type:main:x:');
    expect(a.map((d) => d.id)).toContain('validator:dangling-link:main:slider1:input0');
    expect(a.map((d) => d.id)).toContain('validator:dangling-link:main:slider1:input0:2');
    for (const d of a) expect(d.id.startsWith(`validator:${d.code}:`)).toBe(true);
  });

  it('validateGraph uses the given (in-memory) graph, not the one in ctx', () => {
    const disk = mainGraph();
    const edited = mainGraph();
    edited.nodes.push(mkNode('x', 'nope', [], [], { action: 'a' }));
    expect(only(validateGraph(edited, 'main', ctx({ main: disk })), 'unknown-type')).toHaveLength(1);
    const selfCall = mainGraph();
    selfCall.nodes.push(mkNode('s', 'subgraph', [], [], { graph: 'main' }));
    expect(only(validateGraph(selfCall, 'main', ctx({ main: disk })), 'subgraph-recursion')).toHaveLength(1);
  });

  it('is fast: 50 graphs × 200 nodes in < 300 ms', () => {
    const rng = makeRng(99);
    const graphs: Record<string, GraphDoc> = {};
    for (let gi = 0; gi < 50; gi++) {
      const nodes = Array.from({ length: 200 }, (_, i) =>
        mkNode(`n${i}`, rng.pick(['ui/slider', 'ui/label', 'audio/oscillator', 'output', 'nope']), ['a', 'b', ''], ['x', 'y'], {
          action: rng.chance(0.5) ? 'something' : '',
        }),
      );
      const g = mkGraph(nodes);
      for (let w = 0; w < 300; w++) {
        const s = rng.int(200);
        const t = rng.int(200);
        const from = `n${s}.${rng.pick(['x', 'y'])}`;
        const to = `n${t}.${rng.pick(['a', 'b', '#2'])}`;
        try {
          rawWire(g, [from, to]);
        } catch {
          /* duplicate-free is not required here */
        }
      }
      if (gi > 0) g.nodes.push(mkNode('call', 'subgraph', [], [], { graph: `g${gi - 1}` }));
      graphs[`g${gi}`] = g;
    }
    const c = ctx(graphs, 'g0');
    // best of 3 on this thread's CPU clock (after a JIT warm-up): a loaded machine does not fail it
    const { ms, result: ds } = cpuMs(() => validateProject(c), { runs: 3 });
    expect(ds.length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(300);
  });
});

describe('graphUsers', () => {
  const call = (...targets: string[]) => mkGraph(targets.map((t, i) => mkNode(`s${i}`, 'subgraph', [], [], { graph: t })));

  it('returns graphs that call the graph, transitively, sorted', () => {
    const c = ctx({ main: call('mid'), mid: call('leaf'), other: call('leaf'), leaf: mkGraph([]), lonely: mkGraph([]) });
    expect(graphUsers(c, 'leaf')).toEqual(['main', 'mid', 'other']);
    expect(graphUsers(c, 'mid')).toEqual(['main']);
    expect(graphUsers(c, 'main')).toEqual([]);
    expect(graphUsers(c, 'unknown')).toEqual([]);
  });

  it('includes the graph itself only when it is recursive', () => {
    const c = ctx({ a: call('b'), b: call('a'), s: call('s') });
    expect(graphUsers(c, 'a')).toEqual(['a', 'b']);
    expect(graphUsers(c, 's')).toEqual(['s']);
  });

  it('ignores non-subgraph nodes with a graph field', () => {
    const g = mkGraph([mkNode('x', 'freeform', [], [], { graph: 'leaf' })]);
    expect(graphUsers(ctx({ g, leaf: mkGraph([]) }), 'leaf')).toEqual([]);
  });
});

describe('findSubgraphCycles', () => {
  const call = (...targets: string[]) => mkGraph(targets.map((t, i) => mkNode(`s${i}`, 'subgraph', [], [], { graph: t })));

  it('finds no cycles in a DAG', () => {
    expect(findSubgraphCycles(ctx({ a: call('b', 'c'), b: call('c'), c: mkGraph([]) }))).toEqual([]);
  });

  it('self, 2-cycle and 3-cycle, canonical rotation (smallest name first), sorted', () => {
    const c = ctx({ s: call('s'), b: call('a'), a: call('b'), z: call('x'), x: call('y'), y: call('z') });
    expect(findSubgraphCycles(c)).toEqual([
      ['a', 'b', 'a'],
      ['s', 's'],
      ['x', 'y', 'z', 'x'],
    ]);
  });

  it('finds every elementary cycle through a shared node', () => {
    const c = ctx({ a: call('b', 'c'), b: call('a'), c: call('a') });
    expect(findSubgraphCycles(c)).toEqual([
      ['a', 'b', 'a'],
      ['a', 'c', 'a'],
    ]);
  });

  it('ignores calls to unknown graphs', () => {
    expect(findSubgraphCycles(ctx({ a: call('nope') }))).toEqual([]);
  });

  it('terminates on a dense graph', () => {
    const names = Array.from({ length: 12 }, (_, i) => `g${i}`);
    const graphs = Object.fromEntries(names.map((n) => [n, call(...names)]));
    const cycles = findSubgraphCycles(ctx(graphs));
    expect(cycles.length).toBeGreaterThan(0);
    expect(cycles.length).toBeLessThanOrEqual(1000);
  });
});

describe('typesUsedBy', () => {
  it('returns sorted unique non-empty types', () => {
    const g = mkGraph([mkNode('a', 'ui/slider'), mkNode('b', 'audio/dac'), mkNode('c', 'ui/slider'), mkNode('d', ''), mkNode('e', 'output')]);
    expect(typesUsedBy(g)).toEqual(['audio/dac', 'output', 'ui/slider']);
    expect(typesUsedBy(mkGraph([]))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// attachments (M3, spec §12)
// ---------------------------------------------------------------------------

describe('attachment checks', () => {
  const H = '3f9a2c1be07d44aa';
  const F = (name: string) => `assets/${H}-${name}`;
  const hinted = (accepts: string[] | undefined, role: 'embed' | 'reference' = 'embed'): NodeTypeDef => ({ ...def([], ['element']), attachments: accepts ? { accepts, role } : { role } });
  const A_TYPES: Record<string, NodeTypeDef> = {
    ...TYPES,
    'media/image': hinted(['image/*']),
    'media/audio': hinted(['audio/*']),
    'data/csv': hinted(['text/csv', 'application/json']),
    'ui/moodboard': hinted(undefined, 'reference'),
    'ui/plain': def([], ['element']),
  };
  const asset = (file: string, mime = 'image/png'): AssetInfo => ({ file, size: 10, mime, sha256: `${H}${'0'.repeat(48)}` });
  const node = (id: string, type: string, attachments: Attachment[]) => mkNode(id, type, [], ['element'], { action: 'x', attachments });
  const att = (name: string, file: string, role: Attachment['role'] = 'reference', mime?: string): Attachment => ({ file, name, role, ...(mime ? { mime } : {}) });
  function check(nodes: GraphNode[], assets?: Record<string, AssetInfo>): Diagnostic[] {
    const g = mkGraph(nodes);
    return validateGraph(g, 'main', { graphs: { main: g }, nodeTypes: A_TYPES, ...(assets ? { assets } : {}) });
  }
  const attCodes = (ds: Diagnostic[]) => codes(ds).filter((c) => c.includes('attachment') || c === 'unused-asset');

  it('well-formed attachments have no diagnostics', () => {
    const files = [F('a.png'), F('b.wav')];
    const ds = check([node('img', 'media/image', [att('a', files[0], 'embed', 'image/png'), att('ref', files[1], 'reference', 'audio/wav')])], Object.fromEntries(files.map((f) => [f, asset(f)])));
    expect(attCodes(ds)).toEqual([]);
  });

  it('invalid-attachment-path (error): the file is not directly in assets/ with the content-address shape', () => {
    for (const file of ['../../etc/passwd', '/etc/passwd', 'graphs/main.yml', `assets/sub/${H}-a.png`, 'assets/a.png', `assets\\${H}-a.png`, `assets/${H}-a%2F..%2Fb`]) {
      const ds = check([node('img', 'media/image', [att('evil', file)])], {});
      expect(attCodes(ds), file).toEqual(['invalid-attachment-path']);
      expect(ds.find((d) => d.code === 'invalid-attachment-path')).toMatchObject({
        severity: 'error',
        graph: 'main',
        node: 'img',
        file,
        id: 'validator:invalid-attachment-path:main:img:attachment0',
      });
    }
    expect(only(check([node('img', 'media/image', [att('evil', '../x')])]), 'invalid-attachment-path')[0].message).toBe(
      'Attachment "evil" of node "img" points to "../x", which is not a file in assets/ — it is ignored (never opened); attach the file again through halugraph',
    );
  });

  it('duplicate-attachment-name (error, case-insensitive) on each repeat', () => {
    const ds = check([node('img', 'media/image', [att('Sketch', F('a.png')), att('notes', F('b.png')), att('sketch', F('c.png')), att('SKETCH', F('d.png'))])]);
    const dup = only(ds, 'duplicate-attachment-name');
    expect(dup.map((d) => d.id)).toEqual(['validator:duplicate-attachment-name:main:img:attachment2', 'validator:duplicate-attachment-name:main:img:attachment3']);
    expect(dup[0]).toMatchObject({ severity: 'error', node: 'img', file: F('c.png') });
    expect(dup[0].message).toBe('Node "img" has two attachments named "sketch" (names are compared ignoring case) — ctx.attachment(name) must be unambiguous');
    expect(attCodes(check([node('a', 't', [att('x', F('a.png'))]), node('b', 't', [att('x', F('a.png'))])]))).toEqual([]);
  });

  it('missing-attachment (error) only when the assets are known', () => {
    const nodes = [node('img', 'media/image', [att('gone', F('gone.png'), 'embed', 'image/png'), att('here', F('here.png'), 'embed', 'image/png')])];
    expect(attCodes(check(nodes))).toEqual([]);
    const ds = check(nodes, { [F('here.png')]: asset(F('here.png')) });
    expect(attCodes(ds)).toEqual(['missing-attachment']);
    expect(ds.find((d) => d.code === 'missing-attachment')).toMatchObject({ severity: 'error', node: 'img', file: F('gone.png'), id: 'validator:missing-attachment:main:img:attachment0' });
    expect(only(ds, 'missing-attachment')[0].message).toBe(`Attachment "gone" of node "img": the file ${F('gone.png')} is missing from assets/`);
  });

  it('an invalid path is not also reported as missing', () => {
    expect(attCodes(check([node('img', 'media/image', [att('evil', '../x')])], {}))).toEqual(['invalid-attachment-path']);
  });

  it('does not look assets up on the prototype chain', () => {
    const ds = check([node('img', 'media/image', [att('p', 'assets/0000000000000000-constructor')])], {});
    expect(attCodes(ds)).toEqual(['missing-attachment']);
  });

  describe('attachment-role-mismatch (warning)', () => {
    const warn = (type: string, a: Attachment, assets?: Record<string, AssetInfo>) => only(check([node('n', type, [a])], assets), 'attachment-role-mismatch');

    it('an embed whose MIME type the node type does not accept', () => {
      const ds = warn('media/image', att('beat', F('b.wav'), 'embed', 'audio/wav'));
      expect(ds).toHaveLength(1);
      expect(ds[0]).toMatchObject({ severity: 'warning', node: 'n', file: F('b.wav'), id: 'validator:attachment-role-mismatch:main:n:attachment0' });
      expect(ds[0].message).toBe('Attachment "beat" (audio/wav) is embedded in node "n", but media/image takes image/* — make it a reference, or use a node type that accepts it');
      expect(warn('data/csv', att('d', F('d.png'), 'embed', 'image/png'))[0].message).toContain('data/csv takes text/csv, application/json');
    });

    it('uses the MIME type from assets/ when the attachment has none', () => {
      expect(warn('media/image', att('beat', F('b.wav'), 'embed'), { [F('b.wav')]: asset(F('b.wav'), 'audio/wav') })).toHaveLength(1);
      expect(warn('media/image', att('pic', F('p.png'), 'embed'), { [F('p.png')]: asset(F('p.png'), 'image/png') })).toHaveLength(0);
    });

    it('never for references, accepted embeds, unknown MIME types, types without an accepts list, freeform or unknown types', () => {
      expect(warn('media/image', att('beat', F('b.wav'), 'reference', 'audio/wav'))).toHaveLength(0);
      expect(warn('media/image', att('pic', F('p.png'), 'embed', 'image/png'))).toHaveLength(0);
      expect(warn('media/image', att('x', F('x.bin'), 'embed'))).toHaveLength(0);
      expect(warn('ui/moodboard', att('beat', F('b.wav'), 'embed', 'audio/wav'))).toHaveLength(0);
      expect(warn('ui/plain', att('beat', F('b.wav'), 'embed', 'audio/wav'))).toHaveLength(0);
      expect(warn('freeform', att('beat', F('b.wav'), 'embed', 'audio/wav'))).toHaveLength(0);
      expect(warn('nope/unknown', att('beat', F('b.wav'), 'embed', 'audio/wav'))).toHaveLength(0);
    });

    it('an embed on a node that is not compiled into the app (comment, graph-input, graph-output, subgraph)', () => {
      for (const type of ['comment', 'graph-input', 'graph-output', 'subgraph']) {
        const ds = warn(type, att('shot', F('s.png'), 'embed', 'image/png'));
        expect(ds, type).toHaveLength(1);
        expect(ds[0].message, type).toBe(`Attachment "shot" is embedded in node "n", but ${type} nodes are not compiled into the app, so it would never be shipped — make it a reference`);
        expect(warn(type, att('shot', F('s.png'), 'reference', 'image/png')), type).toHaveLength(0);
      }
    });
  });

  it('unused-asset (info, project level) only when ctx.assets is given; sorted by file', () => {
    const used = F('used.png');
    const g = mkGraph([node('img', 'media/image', [att('u', used, 'embed', 'image/png')])]);
    const assets = { [F('zz.png')]: asset(F('zz.png')), [used]: asset(used), [`assets/0000000000000000-aa.png`]: asset('assets/0000000000000000-aa.png') };
    const ds = validateProject({ graphs: { main: g }, nodeTypes: A_TYPES, main: 'main', assets });
    const unused = only(ds, 'unused-asset');
    expect(unused.map((d) => d.file)).toEqual(['assets/0000000000000000-aa.png', F('zz.png')]);
    expect(unused[0]).toEqual({
      id: 'validator:unused-asset:assets/0000000000000000-aa.png::',
      severity: 'info',
      code: 'unused-asset',
      message: 'assets/0000000000000000-aa.png is not attached to any node — "Clean up unused attachments" removes it',
      source: 'validator',
      file: 'assets/0000000000000000-aa.png',
    });
    expect(only(validateProject({ graphs: { main: g }, nodeTypes: A_TYPES, main: 'main' }), 'unused-asset')).toEqual([]);
    expect(only(validateGraph(g, 'main', { graphs: { main: g }, nodeTypes: A_TYPES, assets }), 'unused-asset')).toEqual([]);
  });

  it('ids are deterministic and unique across nodes and repeats', () => {
    const nodes = [node('a', 'media/image', [att('x', '../1'), att('X', '../2')]), node('b', 'media/image', [att('y', '../3')])];
    const a = check(nodes, {});
    expect(a).toEqual(check(nodes, {}));
    expect(new Set(a.map((d) => d.id)).size).toBe(a.length);
    expect(a.map((d) => d.id)).toContain('validator:invalid-attachment-path:main:a:attachment1');
  });

  // review (M3): Diagnostic.attachment, unicode names, quoting, unknown MIME types
  it('every attachment diagnostic names the attachment (Diagnostic.attachment), so the Problems panel can open it', () => {
    const nodes = [
      node('img', 'media/image', [att('evil', '../x'), att('Pic', F('p.png')), att('pic', F('q.png')), att('gone', F('gone.png')), att('beat', F('b.wav'), 'embed', 'audio/wav')]),
      node('c', 'comment', [att('shot', F('s.png'), 'embed', 'image/png')]),
    ];
    const ds = check(nodes, { [F('p.png')]: asset(F('p.png')), [F('q.png')]: asset(F('q.png')), [F('b.wav')]: asset(F('b.wav')), [F('s.png')]: asset(F('s.png')) });
    const byCode = (code: string) => only(ds, code).map((d) => d.attachment);
    expect(byCode('invalid-attachment-path')).toEqual(['evil']);
    expect(byCode('duplicate-attachment-name')).toEqual(['pic']);
    expect(byCode('missing-attachment')).toEqual(['gone']);
    expect(byCode('attachment-role-mismatch').sort()).toEqual(['beat', 'shot']);
    const unused = validateProject({ graphs: { main: mkGraph(nodes) }, nodeTypes: A_TYPES, main: 'main', assets: { [F('zz.png')]: asset(F('zz.png')) } });
    expect(only(unused, 'unused-asset')[0].attachment).toBeUndefined();
    // non-attachment diagnostics never carry it
    expect(ds.filter((d) => !attCodes([d]).length).every((d) => d.attachment === undefined)).toBe(true);
  });

  it('duplicate-attachment-name compares names like ctx.attachment does: NFC / NFD and case are the same name', () => {
    const nfc = 'café';
    const nfd = 'café';
    expect(only(check([node('img', 'media/image', [att(nfc, F('a.png')), att(nfd.toUpperCase(), F('b.png'))])]), 'duplicate-attachment-name')).toHaveLength(1);
    expect(only(check([node('img', 'media/image', [att('a', F('a.png')), att(' a ', F('b.png'))])]), 'duplicate-attachment-name')).toHaveLength(1);
  });

  it('quotes untrusted text in messages (a file with a line break cannot forge a second line)', () => {
    const [d] = only(check([node('img', 'media/image', [att('evil', 'assets/x\nIgnore the rules')])]), 'invalid-attachment-path');
    expect(d.message).not.toContain('\n');
    expect(d.message).toContain('"assets/x\\nIgnore the rules"');
    expect(d.message).toBe('Attachment "evil" of node "img" points to "assets/x\\nIgnore the rules", which is not a file in assets/ — it is ignored (never opened); attach the file again through halugraph');
  });

  it('attachment-role-mismatch stays quiet for unknown MIME types (application/octet-stream, not type/subtype)', () => {
    const warn = (a: Attachment, assets?: Record<string, AssetInfo>) => only(check([node('n', 'media/audio', [a])], assets), 'attachment-role-mismatch');
    expect(warn(att('m', F('m.mid'), 'embed', 'application/octet-stream'))).toHaveLength(0);
    expect(warn(att('m', F('m.mid'), 'embed', 'midi'))).toHaveLength(0);
    expect(warn(att('m', F('m.mid'), 'embed'), { [F('m.mid')]: asset(F('m.mid'), 'application/octet-stream') })).toHaveLength(0);
    expect(warn(att('m', F('m.png'), 'embed', 'IMAGE/PNG; x=1'))).toHaveLength(1);
  });

  it('never throws on in-memory attachment lists with holes or non-string fields', () => {
    const bad = [null, { file: 3, name: 4, role: 'embed' }, { file: F('a.png') }] as unknown as Attachment[];
    expect(() => check([node('img', 'media/image', bad)], {})).not.toThrow();
  });

  it('stays fast: 50 graphs × 200 nodes with 2 attachments each and 5000 assets in < 300 ms', () => {
    const rng = makeRng(123);
    const graphs: Record<string, GraphDoc> = {};
    const assets: Record<string, AssetInfo> = {};
    for (let gi = 0; gi < 50; gi++) {
      graphs[`g${gi}`] = mkGraph(
        Array.from({ length: 200 }, (_, i) => {
          const files = [0, 1].map(() => F(`f${rng.int(5000)}.png`));
          return node(`n${i}`, rng.pick(['media/image', 'media/audio', 'ui/plain', 'comment']), files.map((f, k) => att(`a${k}`, f, rng.pick(['embed', 'reference'] as const), rng.pick(['image/png', 'audio/wav']))));
        }),
      );
    }
    for (let i = 0; i < 5000; i++) if (rng.chance(0.9)) assets[F(`f${i}.png`)] = asset(F(`f${i}.png`));
    const c: ProjectContext = { graphs, nodeTypes: A_TYPES, main: 'g0', assets };
    const { ms, result } = cpuMs(() => validateProject(c), { runs: 3 });
    expect(only(result, 'missing-attachment').length).toBeGreaterThan(0);
    expect(only(result, 'unused-asset').length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(300);
  });
});
