import {
  CUSTOM_PORT_FREE_TYPES,
  acceptsCustomPorts,
  addDescribedPort,
  addWiredPort,
  customPortFlags,
  declaredPorts,
  describeGeneratedPort,
  editPort,
  generatedPortSpec,
  isCustomPort,
  setPortDescription,
  suggestPortName,
  type DeclaredPorts,
  type NewPortWire,
} from './customPorts';
import { formatLink } from './links';
import { getEdges, normalizeGraph } from './graph';
import type { Edge, GraphDoc, GraphNode, NodeTypeDef, Side } from './types';
import { clone, danglingLinks, deepFreeze, invariantProblems, makeRng, mkGraph, mkNode, rawWire, TRICKY_STRINGS } from './testHelpers';

const def = (inputs: string[], outputs: string[], descriptions: Record<string, string> = {}): NodeTypeDef => ({
  function: 'f',
  approach: '',
  deliverables: '',
  preconditions: '',
  inputs: inputs.map((name) => (descriptions[`in:${name}`] ? { name, description: descriptions[`in:${name}`] } : { name })),
  outputs: outputs.map((name) => (descriptions[`out:${name}`] ? { name, description: descriptions[`out:${name}`] } : { name })),
});

const SLIDER = def(['min', 'max'], ['value', 'element'], { 'out:value': 'The slider position, min..max' });
const OSC = def(['frequency', 'type'], ['signal'], { 'in:frequency': 'Pitch in Hz' });
const TYPES: Record<string, NodeTypeDef> = { 'ui/slider': SLIDER, 'audio/oscillator': OSC };
const lookup = (n: GraphNode): DeclaredPorts | undefined => (Object.hasOwn(TYPES, n.type) ? TYPES[n.type] : undefined);

/** slider1.value → osc1.frequency, osc1.signal → amp1.in (amp1 is a freeform node) */
function fixture(): GraphDoc {
  const g = mkGraph([
    mkNode('slider1', 'ui/slider', ['min', 'max'], ['value', 'element']),
    mkNode('osc1', 'audio/oscillator', ['frequency', 'type'], ['signal']),
    mkNode('amp1', 'freeform', ['in'], ['out']),
  ]);
  return deepFreeze(rawWire(g, ['slider1.value', 'osc1.frequency'], ['osc1.signal', 'amp1.in']));
}

function node(g: GraphDoc, id: string): GraphNode {
  return g.nodes.find((n) => n.id === id)!;
}

function edge(g: GraphDoc, from: string, to: string): Edge {
  const e = getEdges(g).find((x) => `${x.source.node}.${x.source.index}` === from && `${x.target.node}.${x.target.index}` === to);
  if (!e) throw new Error(`no edge ${from} -> ${to}`);
  return e;
}

function expectCanonical(g: GraphDoc) {
  expect(invariantProblems(g)).toEqual([]);
  expect(normalizeGraph(g)).toBe(g);
  expect(danglingLinks(g)).toEqual([]);
}

describe('isCustomPort / customPortFlags', () => {
  const n = mkNode('osc1', 'audio/oscillator', ['frequency', 'type', 'wobble', 'frequency', ''], ['signal', 'extra']);

  it('a port is defined when the type declares a port with that name on that side; else custom', () => {
    expect(customPortFlags(n, 'input', OSC)).toEqual([false, false, true, true, true]);
    expect(customPortFlags(n, 'output', OSC)).toEqual([false, true]);
    expect(isCustomPort(n, 'input', 2, OSC)).toBe(true);
    expect(isCustomPort(n, 'input', 0, OSC)).toBe(false);
  });

  it('the side matters: a name declared as an output is custom as an input', () => {
    const m = mkNode('x', 'audio/oscillator', ['signal'], ['frequency']);
    expect(customPortFlags(m, 'input', OSC)).toEqual([true]);
    expect(customPortFlags(m, 'output', OSC)).toEqual([true]);
  });

  it('duplicates: the k-th port with a name is defined only when the type declares it k times', () => {
    const d = def(['a', 'a'], []);
    const m = mkNode('x', 't', ['a', 'a', 'a'], []);
    expect(customPortFlags(m, 'input', d)).toEqual([false, false, true]);
  });

  it('unknown types (no definition) declare nothing: every port is custom', () => {
    expect(customPortFlags(n, 'input', undefined)).toEqual([true, true, true, true, true]);
    expect(customPortFlags(n, 'output', null)).toEqual([true, true]);
  });

  it('comment, graph-input and graph-output ports are never custom (they have no + either)', () => {
    for (const type of CUSTOM_PORT_FREE_TYPES) {
      const m = mkNode('x', type, ['a'], ['b']);
      expect(customPortFlags(m, 'input', undefined), type).toEqual([false]);
      expect(customPortFlags(m, 'output', undefined), type).toEqual([false]);
      expect(acceptsCustomPorts(type)).toBe(false);
    }
    expect(acceptsCustomPorts('audio/oscillator')).toBe(true);
    expect(acceptsCustomPorts('subgraph')).toBe(true);
    expect(acceptsCustomPorts('output')).toBe(true);
  });

  it('out-of-range indices are not custom', () => {
    expect(isCustomPort(n, 'input', 9, OSC)).toBe(false);
    expect(isCustomPort(n, 'input', -1, OSC)).toBe(false);
    expect(isCustomPort(n, 'input', 1.5, OSC)).toBe(false);
  });
});

describe('declaredPorts', () => {
  const child = mkGraph([
    mkNode('gi', 'graph-input', [], ['note']),
    mkNode('go', 'graph-output', ['audio'], []),
  ]);
  const ctx = { graphs: { 'lib/voice': child }, nodeTypes: { ...TYPES, subgraph: def([], []) } };

  it('is the node type definition for ordinary nodes (undefined when unknown)', () => {
    expect(declaredPorts(mkNode('o', 'audio/oscillator'), ctx)).toBe(OSC);
    expect(declaredPorts(mkNode('o', 'nope/nope'), ctx)).toBeUndefined();
    expect(declaredPorts(mkNode('o', '__proto__'), ctx)).toBeUndefined();
  });

  it('is the target graph’s interface for subgraph nodes (so mirrored ports are defined)', () => {
    const sub = mkNode('v', 'subgraph', ['note', 'extra'], ['audio'], { graph: 'lib/voice' });
    const d = declaredPorts(sub, ctx);
    expect(d?.inputs?.map((p) => p.name)).toEqual(['note']);
    expect(customPortFlags(sub, 'input', d)).toEqual([false, true]);
    expect(customPortFlags(sub, 'output', d)).toEqual([false]);
  });

  it('falls back to the subgraph type file when the target graph is missing', () => {
    const sub = mkNode('v', 'subgraph', ['note'], [], { graph: 'gone' });
    expect(declaredPorts(sub, ctx)).toBe(ctx.nodeTypes.subgraph);
  });
});

describe('suggestPortName', () => {
  const n = mkNode('x', 't', ['in1', 'in3', 'value', 'value_2'], ['out1']);

  it('without a base: the first free in1, in2 … / out1, out2 …', () => {
    expect(suggestPortName(n, 'input')).toBe('in2');
    expect(suggestPortName(n, 'output')).toBe('out2');
    expect(suggestPortName(mkNode('e', 't'), 'input')).toBe('in1');
    expect(suggestPortName(mkNode('e', 't'), 'output', '   ')).toBe('out1');
  });

  it('a base is trimmed and made unique on that side with _2, _3 …', () => {
    expect(suggestPortName(n, 'input', '  gain ')).toBe('gain');
    expect(suggestPortName(n, 'input', 'value')).toBe('value_3');
    expect(suggestPortName(n, 'output', 'value')).toBe('value');
    expect(suggestPortName(n, 'output', 'out1')).toBe('out1_2');
  });

  it('never returns __proto__, an index-like name or a name with line breaks', () => {
    expect(suggestPortName(n, 'input', '__proto__')).toBe('__proto___2');
    expect(suggestPortName(n, 'input', '#3')).toBe('3');
    expect(suggestPortName(n, 'input', 'a\nb\tc')).toBe('a b c');
  });

  it('property: any base gives a fresh, trimmed name that links canonically (seeded)', () => {
    const rng = makeRng(4242);
    const pool = [...TRICKY_STRINGS, '', ' ', '#0', '#12', '__proto__', 'in1', 'x.y', 'ü', 'a a', '\n', '#abc'];
    for (let i = 0; i < 400; i++) {
      const names = Array.from({ length: rng.int(6) }, () => rng.pick(pool));
      const m = mkNode('node1', 't', names, names);
      const side: Side = rng.chance(0.5) ? 'input' : 'output';
      const base = rng.chance(0.2) ? undefined : rng.pick(pool);
      const name = suggestPortName(m, side, base);
      const ctx = `seed 4242 #${i}: ${JSON.stringify({ names, base, name })}`;
      expect(name, ctx).not.toBe('');
      expect(name, ctx).toBe(name.trim());
      expect(name, ctx).not.toBe('__proto__');
      expect(name, ctx).not.toMatch(/^#\d+$/);
      expect(name, ctx).not.toMatch(/[\r\n\t]/);
      expect(names, ctx).not.toContain(name);
      const ports = [...m.inputs, { name, connection: [] }];
      expect(formatLink('node1', ports, ports.length - 1), ctx).toBe(`node1.${name}`);
    }
  });
});

describe('describeGeneratedPort', () => {
  const slider = mkNode('slider1', 'ui/slider', ['min'], ['value', 'element', '']);
  const osc = mkNode('osc1', 'audio/oscillator', ['frequency', 'type'], ['signal']);

  it('prefers the peer port’s own description', () => {
    const own = { ...slider, outputs: slider.outputs.map((p, i) => (i === 0 ? { ...p, description: '  Loudness 0..1 ' } : p)) };
    expect(describeGeneratedPort('input', { node: own, index: 0, def: SLIDER })).toBe('Loudness 0..1');
  });

  it('then the peer node type’s description of that port', () => {
    expect(describeGeneratedPort('input', { node: slider, index: 0, def: SLIDER })).toBe('The slider position, min..max');
    expect(describeGeneratedPort('output', { node: osc, index: 0, def: OSC })).toBe('Pitch in Hz');
  });

  it('else a sentence naming the peer port, node and type', () => {
    expect(describeGeneratedPort('input', { node: slider, index: 1, def: SLIDER })).toBe('Receives `element` from slider1 (ui/slider).');
    expect(describeGeneratedPort('output', { node: osc, index: 1, def: OSC })).toBe('Sends to `type` of osc1 (audio/oscillator).');
    expect(describeGeneratedPort('input', { node: slider, index: 2 })).toBe('Receives `#2` from slider1 (ui/slider).');
  });

  it('names the target graph of a subgraph peer', () => {
    const sub = mkNode('voice1', 'subgraph', [], ['audio'], { graph: 'lib/voice' });
    expect(describeGeneratedPort('input', { node: sub, index: 0 })).toBe('Receives `audio` from voice1 (subgraph lib/voice).');
  });

  it('lists several peers (a bulk rewire)', () => {
    const lfo = mkNode('lfo1', 'math/lfo', [], ['out']);
    expect(describeGeneratedPort('input', [{ node: slider, index: 1 }, { node: lfo, index: 0 }])).toBe(
      'Receives `element` from slider1 (ui/slider) and `out` from lfo1 (math/lfo).',
    );
    expect(
      describeGeneratedPort('output', [
        { node: osc, index: 0 },
        { node: osc, index: 1 },
        { node: lfo, index: 0 },
      ]),
    ).toBe('Sends to `frequency` of osc1 (audio/oscillator), `type` of osc1 (audio/oscillator) and `#0` of lfo1 (math/lfo).');
    expect(describeGeneratedPort('input', [])).toBe('');
  });
});

describe('addDescribedPort', () => {
  it('appends a port with a trimmed name and a description; the input is untouched', () => {
    const g = fixture();
    const before = clone(g);
    const next = addDescribedPort(g, 'osc1', 'input', { name: ' detune ', description: ' Cents ' });
    expect(node(next, 'osc1').inputs[2]).toEqual({ name: 'detune', connection: [], description: 'Cents' });
    expect(g).toEqual(before);
    expectCanonical(next);
  });

  it('omits a blank description; unknown node → same reference', () => {
    const g = fixture();
    expect(node(addDescribedPort(g, 'osc1', 'output', { name: 'x', description: '  ' }), 'osc1').outputs[1]).toEqual({ name: 'x', connection: [] });
    expect(addDescribedPort(g, 'nope', 'input', { name: 'x' })).toBe(g);
  });

  it('revives a dangling link that named the new port (it becomes a real wire)', () => {
    const g = clone(fixture());
    node(g, 'slider1').outputs[1].connection.push('osc1.later');
    const next = addDescribedPort(deepFreeze(g), 'osc1', 'input', { name: 'later' });
    expect(node(next, 'osc1').inputs[2].connection).toEqual(['slider1.element']);
    expectCanonical(next);
  });
});

describe('editPort', () => {
  it('renames (peers follow) and sets / clears the description in one op', () => {
    const g = fixture();
    const a = editPort(g, 'osc1', 'input', 0, { name: 'pitch', description: 'Hz' });
    expect(node(a, 'osc1').inputs[0]).toEqual({ name: 'pitch', connection: ['slider1.value'], description: 'Hz' });
    expect(node(a, 'slider1').outputs[0].connection).toEqual(['osc1.pitch']);
    expectCanonical(a);
    const b = editPort(a, 'osc1', 'input', 0, { description: '' });
    expect(node(b, 'osc1').inputs[0]).toEqual({ name: 'pitch', connection: ['slider1.value'] });
  });

  it('no change / bad address → same reference', () => {
    const g = fixture();
    expect(editPort(g, 'osc1', 'input', 0, { name: 'frequency' })).toBe(g);
    expect(editPort(g, 'osc1', 'input', 0, {})).toBe(g);
    expect(editPort(g, 'osc1', 'input', 7, { name: 'x' })).toBe(g);
    expect(editPort(g, 'zz', 'input', 0, { name: 'x' })).toBe(g);
  });

  it('an unnamed port is linked by #index', () => {
    const g = fixture();
    const next = editPort(g, 'osc1', 'input', 0, { name: '' });
    expect(node(next, 'slider1').outputs[0].connection).toEqual(['osc1.#0']);
    expectCanonical(next);
  });
});

describe('setPortDescription', () => {
  it('sets the text exactly as typed (a live field), removes it when blank, same reference on no-op', () => {
    const g = fixture();
    const a = setPortDescription(g, 'osc1', 'input', 0, 'Pitch ');
    expect(node(a, 'osc1').inputs[0].description).toBe('Pitch ');
    expect(setPortDescription(a, 'osc1', 'input', 0, 'Pitch ')).toBe(a);
    expect('description' in node(setPortDescription(a, 'osc1', 'input', 0, '  '), 'osc1').inputs[0]).toBe(false);
    expect(setPortDescription(g, 'osc1', 'input', 0, '')).toBe(g);
    expect(setPortDescription(g, 'osc1', 'input', 5, 'x')).toBe(g);
    expect(setPortDescription(g, 'nope', 'input', 0, 'x')).toBe(g);
    expectCanonical(a);
  });
});

describe('addWiredPort', () => {
  it('connect: a new input wired from an output (one op, symmetric)', () => {
    const g = fixture();
    const next = addWiredPort(g, 'amp1', 'input', { name: 'value', description: 'd' }, { kind: 'connect', peer: { node: 'slider1', index: 0 } });
    expect(node(next, 'amp1').inputs[1]).toEqual({ name: 'value', connection: ['slider1.value'], description: 'd' });
    expect(node(next, 'slider1').outputs[0].connection).toEqual(['osc1.frequency', 'amp1.value']);
    expectCanonical(next);
  });

  it('connect: a new output wired to an input; a self-loop is allowed (feedback)', () => {
    const g = fixture();
    const next = addWiredPort(g, 'osc1', 'output', { name: 'fb' }, { kind: 'connect', peer: { node: 'osc1', index: 1 } });
    expect(node(next, 'osc1').outputs[1]).toEqual({ name: 'fb', connection: ['osc1.type'] });
    expect(node(next, 'osc1').inputs[1].connection).toEqual(['osc1.fb']);
    expectCanonical(next);
  });

  it('reconnect: the end on that side moves onto the new port; the fixed end keeps its link position', () => {
    const g = fixture();
    const e = edge(g, 'slider1.0', 'osc1.0');
    const next = addWiredPort(g, 'amp1', 'input', { name: 'value' }, { kind: 'reconnect', edge: e });
    expect(node(next, 'osc1').inputs[0].connection).toEqual([]);
    expect(node(next, 'amp1').inputs[1].connection).toEqual(['slider1.value']);
    expect(node(next, 'slider1').outputs[0].connection).toEqual(['amp1.value']);
    expectCanonical(next);
    const out = addWiredPort(g, 'amp1', 'output', { name: 'sig' }, { kind: 'reconnect', edge: e });
    expect(node(out, 'amp1').outputs[1].connection).toEqual(['osc1.frequency']);
    expect(node(out, 'osc1').inputs[0].connection).toEqual(['amp1.sig']);
    expectCanonical(out);
  });

  it('move: all wires of a port move onto the new port (bulk rewire)', () => {
    const g = rawWire(clone(fixture()), ['slider1.element', 'osc1.type'], ['slider1.element', 'amp1.in']);
    const frozen = deepFreeze(g);
    const next = addWiredPort(frozen, 'amp1', 'output', { name: 'element' }, { kind: 'move', from: { node: 'slider1', side: 'output', index: 1 } });
    expect(node(next, 'slider1').outputs[1].connection).toEqual([]);
    expect(node(next, 'amp1').outputs[1].connection).toEqual(['osc1.type', 'amp1.in']);
    expect(node(next, 'osc1').inputs[1].connection).toEqual(['amp1.element']);
    expectCanonical(next);
  });

  it('every invalid request returns the same reference (no port is added)', () => {
    const g = fixture();
    const bad: [string, Side, NewPortWire][] = [
      ['nope', 'input', { kind: 'connect', peer: { node: 'slider1', index: 0 } }],
      ['amp1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 9 } }],
      ['amp1', 'input', { kind: 'connect', peer: { node: 'ghost', index: 0 } }],
      ['amp1', 'input', { kind: 'reconnect', edge: { id: 'x', source: { node: 'amp1', index: 0 }, target: { node: 'osc1', index: 0 } } }],
      ['amp1', 'output', { kind: 'move', from: { node: 'slider1', side: 'input', index: 0 } }],
      ['amp1', 'output', { kind: 'move', from: { node: 'slider1', side: 'output', index: 1 } }], // no wires to move
      ['amp1', 'input', { kind: 'move', from: { node: 'zz', side: 'input', index: 0 } }],
    ];
    for (const [id, side, wire] of bad) expect(addWiredPort(g, id, side, { name: 'x' }, wire), JSON.stringify(wire)).toBe(g);
  });

  it('the new port revives a dangling link that already wires it to the peer: the port is still added (review)', () => {
    // a.foo holds a dangling `b.foo` (b has no input foo yet); a wire from a.foo dropped on b's input `+`
    const g = mkGraph([mkNode('a', 'freeform', [], ['foo']), mkNode('b', 'freeform', ['in'], [])]);
    g.nodes[0].outputs[0].connection.push('b.foo');
    const frozen = deepFreeze(g);
    const wire: NewPortWire = { kind: 'connect', peer: { node: 'a', index: 0 } };
    const spec = generatedPortSpec(frozen, 'b', 'input', wire, lookup)!;
    expect(spec.name).toBe('foo');
    const next = addWiredPort(frozen, 'b', 'input', spec, wire);
    expect(next).not.toBe(frozen);
    expect(node(next, 'b').inputs.map((p) => [p.name, p.connection])).toEqual([
      ['in', []],
      ['foo', ['a.foo']],
    ]);
    expect(node(next, 'a').outputs[0].connection).toEqual(['b.foo']);
    expectCanonical(next);
  });
});

describe('generatedPortSpec', () => {
  it('connect: named after the peer port, described from its type', () => {
    const g = fixture();
    expect(generatedPortSpec(g, 'amp1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 0 } }, lookup)).toEqual({
      name: 'value',
      description: 'The slider position, min..max',
    });
    expect(generatedPortSpec(g, 'amp1', 'output', { kind: 'connect', peer: { node: 'osc1', index: 1 } }, lookup)).toEqual({
      name: 'type',
      description: 'Sends to `type` of osc1 (audio/oscillator).',
    });
  });

  it('the name is made unique on the target side', () => {
    const g = fixture();
    const once = addWiredPort(g, 'amp1', 'input', { name: 'value' }, { kind: 'connect', peer: { node: 'slider1', index: 0 } });
    expect(generatedPortSpec(once, 'amp1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 0 } }, lookup)?.name).toBe('value_2');
  });

  it('an unnamed peer port → the peer node id', () => {
    const g = clone(fixture());
    node(g, 'slider1').outputs[1].name = '';
    expect(generatedPortSpec(g, 'amp1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 1 } }, lookup)).toEqual({
      name: 'slider1',
      description: 'Receives `#1` from slider1 (ui/slider).',
    });
  });

  it('reconnect: named after the FIXED end of the wire', () => {
    const g = fixture();
    const e = edge(g, 'slider1.0', 'osc1.0');
    expect(generatedPortSpec(g, 'amp1', 'input', { kind: 'reconnect', edge: e }, lookup)?.name).toBe('value');
    expect(generatedPortSpec(g, 'amp1', 'output', { kind: 'reconnect', edge: e }, lookup)).toEqual({ name: 'frequency', description: 'Pitch in Hz' });
  });

  it('move: named after the picked-up port; described by it, else by a sentence over its peers', () => {
    const g = rawWire(clone(fixture()), ['slider1.element', 'osc1.type'], ['slider1.element', 'amp1.in']);
    expect(generatedPortSpec(g, 'amp1', 'output', { kind: 'move', from: { node: 'slider1', side: 'output', index: 1 } }, lookup)).toEqual({
      name: 'element',
      description: 'Sends to `type` of osc1 (audio/oscillator) and `in` of amp1 (freeform).',
    });
    expect(generatedPortSpec(g, 'amp1', 'input', { kind: 'move', from: { node: 'osc1', side: 'input', index: 0 } }, lookup)).toEqual({
      name: 'frequency',
      description: 'Pitch in Hz',
    });
  });

  it('null for requests that cannot be wired', () => {
    const g = fixture();
    expect(generatedPortSpec(g, 'nope', 'input', { kind: 'connect', peer: { node: 'slider1', index: 0 } }, lookup)).toBeNull();
    expect(generatedPortSpec(g, 'amp1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 7 } }, lookup)).toBeNull();
    expect(generatedPortSpec(g, 'amp1', 'output', { kind: 'move', from: { node: 'slider1', side: 'output', index: 1 } }, lookup)).toBeNull();
  });
});

describe('property: generated + wired ports keep every §3.5 invariant (seeded)', () => {
  it('random drops on + over random graphs', () => {
    const rng = makeRng(90210);
    const types = ['ui/slider', 'audio/oscillator', 'freeform', 'math/x'];
    const names = ['', 'a', 'value', 'x.y', '#1', ' pad ', 'ü', 'a', 'in1', '__proto__', 'constructor', '#3', '日本 🎉', 'tab\there', 'value_2'];
    for (let round = 0; round < 60; round++) {
      let g: GraphDoc = mkGraph(
        Array.from({ length: 2 + rng.int(4) }, (_, i) =>
          mkNode(`n${i}`, rng.pick(types), Array.from({ length: rng.int(4) }, () => rng.pick(names)), Array.from({ length: rng.int(4) }, () => rng.pick(names))),
        ),
      );
      g = normalizeGraph(g);
      // dangling links to ports that a drop on + may create (review: they revive as the port appears)
      if (rng.chance(0.5)) {
        const raw = clone(g);
        for (let k = rng.int(3); k >= 0; k--) {
          const from = rng.pick(raw.nodes);
          const to = rng.pick(raw.nodes);
          const ports = rng.chance(0.5) ? from.outputs : from.inputs;
          if (!ports.length) continue;
          const port = rng.pick(ports);
          // often the port's own name: exactly the name a drop of this port on `to`'s + generates
          port.connection.push(`${to.id}.${rng.chance(0.6) && port.name.trim() ? port.name.trim() : rng.pick(['a', 'value', 'x.y', 'ü', 'n0', 'value_2'])}`);
        }
        g = normalizeGraph(raw);
      }
      for (let step = 0; step < 25; step++) {
        const before = deepFreeze(g);
        const snapshot = JSON.stringify(before);
        const target = rng.pick(before.nodes);
        const side: Side = rng.chance(0.5) ? 'input' : 'output';
        const other = rng.pick(before.nodes);
        const peerSide: Side = side === 'input' ? 'output' : 'input';
        const peerPorts = peerSide === 'input' ? other.inputs : other.outputs;
        const edges = getEdges(before);
        const kind = rng.int(3);
        let wire: NewPortWire;
        if (kind === 0 || (kind === 1 && edges.length === 0)) wire = { kind: 'connect', peer: { node: other.id, index: rng.int(peerPorts.length + 1) } };
        else if (kind === 1) wire = { kind: 'reconnect', edge: rng.pick(edges) };
        else wire = { kind: 'move', from: { node: other.id, side, index: rng.int(3) } };
        const spec = generatedPortSpec(before, target.id, side, wire, lookup);
        const next = spec ? addWiredPort(before, target.id, side, spec, wire) : before;
        const ctx = `seed 90210 round ${round} step ${step}: ${JSON.stringify({ target: target.id, side, wire, spec })}`;
        expect(JSON.stringify(before), ctx).toBe(snapshot);
        expect(invariantProblems(next), ctx).toEqual([]);
        expect(normalizeGraph(next), ctx).toBe(next);
        // no op adds a dangling link (seeded ones may revive)
        expect(danglingLinks(next).filter((l) => !danglingLinks(before).includes(l)), ctx).toEqual([]);
        if (spec) {
          expect(next, `${ctx}: a valid spec must add a port`).not.toBe(before);
          const ports = side === 'input' ? node(next, target.id).inputs : node(next, target.id).outputs;
          const added = ports[ports.length - 1];
          expect(added.name, ctx).toBe(spec.name);
          expect(ports.filter((p) => p.name === spec.name), ctx).toHaveLength(1);
          expect(added.connection.length, ctx).toBeGreaterThan(0);
          // the generated name links canonically (never `#index`), and is never a prototype key
          expect(formatLink(target.id, ports, ports.length - 1), ctx).toBe(`${target.id}.${spec.name}`);
          expect(spec.name, ctx).not.toBe('__proto__');
        } else {
          // no spec → the wire cannot be applied: whatever the name, nothing changes (same reference)
          expect(addWiredPort(before, target.id, side, { name: 'x' }, wire), ctx).toBe(before);
        }
        g = next;
      }
    }
  });
});
