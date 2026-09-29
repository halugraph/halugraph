import type { GraphDoc } from '../../shared';
import { cpuMs } from '../../shared/testHelpers';
import { docNow, gnode, port, seedStore, typeDef, TEST_TYPES } from '../editors/graph/test-utils';
import { addCustomPort, cancelNewPort, customFlagsKey, editCustomPort, mirrorOf, portNameProblem, promotePortToType, promoteProblem } from './customPorts';
import { useStore } from './store';

/** slider1.value → osc1.freq ; voice1 calls lib/voice (inputs: note ; outputs: audio) */
function graphs(): Record<string, GraphDoc> {
  return {
    main: {
      description: '',
      nodes: [
        gnode('slider1', 'ui/slider', { outputs: [port('value', ['osc1.freq']), port('element')] }),
        gnode('osc1', 'audio/osc', { inputs: [port('freq', ['slider1.value'])], outputs: [port('signal')] }),
        gnode('voice1', 'subgraph', { graph: 'lib/voice', inputs: [port('note')], outputs: [port('audio')] }),
        gnode('note1', 'comment', { inputs: [], outputs: [] }),
      ],
    },
    'lib/voice': {
      description: '',
      nodes: [
        gnode('gi1', 'graph-input', { inputs: [], outputs: [port('note')], position: { x: 100, y: 40 } }),
        gnode('go1', 'graph-output', { inputs: [port('audio')], outputs: [], position: { x: 600, y: 40 } }),
      ],
    },
  };
}

const TYPES = { ...TEST_TYPES, 'audio/osc': typeDef({ inputs: [{ name: 'freq', description: 'Pitch in Hz' }], outputs: [{ name: 'signal' }] }) };

function node(id: string, graph = 'main') {
  return docNow(graph).nodes.find((n) => n.id === id)!;
}

beforeEach(() => seedStore(graphs(), TYPES));

describe('addCustomPort (click on +)', () => {
  it('adds in1 / out1 … as one undo step and returns the new port', () => {
    expect(addCustomPort('main', 'osc1', 'input')).toEqual({ node: 'osc1', side: 'input', index: 1 });
    expect(node('osc1').inputs[1]).toEqual({ name: 'in1', connection: [] });
    expect(addCustomPort('main', 'osc1', 'output')).toEqual({ node: 'osc1', side: 'output', index: 1 });
    expect(node('osc1').outputs[1].name).toBe('out1');
    useStore.getState().undo('main');
    useStore.getState().undo('main');
    expect(node('osc1').inputs).toHaveLength(1);
    expect(node('osc1').outputs).toHaveLength(1);
  });

  it('refuses comment / graph-input / graph-output nodes and unknown nodes', () => {
    expect(addCustomPort('main', 'note1', 'input')).toBeNull();
    expect(addCustomPort('lib/voice', 'gi1', 'output')).toBeNull();
    expect(addCustomPort('main', 'ghost', 'input')).toBeNull();
    expect(addCustomPort('nope', 'osc1', 'input')).toBeNull();
    expect(useStore.getState().graphs.main.past).toHaveLength(0);
  });

  it('on a subgraph node also adds a matching graph-input to the target graph — ONE undo step for both', () => {
    const before = docNow('lib/voice');
    expect(addCustomPort('main', 'voice1', 'input')).toEqual({ node: 'voice1', side: 'input', index: 1 });
    expect(node('voice1').inputs.map((p) => p.name)).toEqual(['note', 'in1']);
    const added = docNow('lib/voice').nodes[2];
    expect(added).toMatchObject({ type: 'graph-input', inputs: [], outputs: [{ name: 'in1', connection: [] }] });
    expect(added.position).toEqual({ x: 100, y: 104 }); // stacked under the existing graph-input
    // outputs mirror as graph-output, placed right of everything
    addCustomPort('main', 'voice1', 'output');
    const out = docNow('lib/voice').nodes[3];
    expect(out).toMatchObject({ type: 'graph-output', inputs: [{ name: 'out1' }], outputs: [] });
    expect(out.position).toEqual({ x: 600, y: 104 });
    useStore.getState().undo('lib/voice'); // undo in EITHER graph undoes both
    useStore.getState().undo('main');
    expect(docNow('lib/voice')).toBe(before);
    expect(node('voice1').inputs).toHaveLength(1);
    useStore.getState().redo('lib/voice');
    expect(node('voice1').inputs).toHaveLength(2);
    expect(docNow('lib/voice').nodes).toHaveLength(3);
  });

  it('the first graph-input / graph-output of a target goes left / right of everything', () => {
    seedStore({ ...graphs(), 'lib/voice': { description: '', nodes: [gnode('osc', 'ui/slider', { position: { x: 200, y: 80 } })] } }, TYPES);
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'voice1' ? { ...n, inputs: [], outputs: [] } : n)) }));
    addCustomPort('main', 'voice1', 'input');
    addCustomPort('main', 'voice1', 'output');
    const [, gi, go] = docNow('lib/voice').nodes;
    expect(gi).toMatchObject({ type: 'graph-input', position: { x: -40, y: 80 } });
    expect(go).toMatchObject({ type: 'graph-output', position: { x: 500, y: 80 } });
  });

  it('a subgraph without a usable target only gets the port', () => {
    seedStore({ main: { description: '', nodes: [gnode('v', 'subgraph', { graph: 'gone', inputs: [], outputs: [] })] } }, TYPES);
    expect(mirrorOf('main', 'v')).toBeNull();
    expect(addCustomPort('main', 'v', 'input')).toEqual({ node: 'v', side: 'input', index: 0 });
  });
});

describe('addCustomPort with a wire (drop on +)', () => {
  it('connect: generated name + description from the peer, wired, one undo step', () => {
    const ref = addCustomPort('main', 'osc1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 1 } });
    expect(ref).toEqual({ node: 'osc1', side: 'input', index: 1 });
    expect(node('osc1').inputs[1]).toEqual({ name: 'element', connection: ['slider1.element'], description: 'Receives `element` from slider1 (ui/slider).' });
    useStore.getState().undo('main');
    expect(node('osc1').inputs).toHaveLength(1);
    expect(node('slider1').outputs[1].connection).toEqual([]);
  });

  it('reconnect and bulk move onto a new port', () => {
    const edge = { id: 'x', source: { node: 'slider1', index: 0 }, target: { node: 'osc1', index: 0 } };
    addCustomPort('main', 'voice1', 'input', { kind: 'reconnect', edge });
    expect(node('voice1').inputs[1]).toMatchObject({ name: 'value', connection: ['slider1.value'] });
    expect(docNow('lib/voice').nodes[2].outputs[0]).toMatchObject({ name: 'value' });
    addCustomPort('main', 'osc1', 'output', { kind: 'move', from: { node: 'slider1', side: 'output', index: 0 } });
    expect(node('osc1').outputs[1]).toMatchObject({ name: 'value', connection: ['voice1.value'] });
  });

  it('a subgraph node’s generated name is free on the node AND in the called graph’s interface: value_3, not value_2_2 (review)', () => {
    // drifted: voice1 shows note, value; lib/voice declares note, value_2
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'voice1' ? { ...n, inputs: [port('note'), port('value')] } : n)) }));
    useStore.getState().updateGraph('lib/voice', (g) => ({ ...g, nodes: [...g.nodes, gnode('gi2', 'graph-input', { inputs: [], outputs: [port('value_2')], position: { x: 100, y: 120 } })] }));
    const ref = addCustomPort('main', 'voice1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 0 } })!;
    expect(node('voice1').inputs[ref.index].name).toBe('value_3');
    expect(docNow('lib/voice').nodes.at(-1)!.outputs[0].name).toBe('value_3');
  });

  it('a wire that cannot be applied adds nothing', () => {
    expect(addCustomPort('main', 'osc1', 'output', { kind: 'move', from: { node: 'slider1', side: 'output', index: 1 } })).toBeNull();
    expect(useStore.getState().graphs.main.past).toHaveLength(0);
  });
});

describe('editCustomPort / cancelNewPort', () => {
  it('amend: naming the port just added stays ONE undo step (also for the mirrored graph-input)', () => {
    const ref = addCustomPort('main', 'voice1', 'input')!;
    expect(editCustomPort('main', ref, { name: 'velocity', description: 'How hard' }, { amend: true })).toBe(true);
    expect(node('voice1').inputs[1]).toEqual({ name: 'velocity', connection: [], description: 'How hard' });
    expect(docNow('lib/voice').nodes[2].outputs[0]).toEqual({ name: 'velocity', connection: [], description: 'How hard' });
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    useStore.getState().undo('main');
    expect(node('voice1').inputs).toHaveLength(1);
    expect(docNow('lib/voice').nodes).toHaveLength(2);
  });

  it('without amend an edit is its own step; renames follow wires', () => {
    editCustomPort('main', { node: 'osc1', side: 'input', index: 0 }, { name: 'pitch' });
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.pitch']);
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
  });

  it('refuses a name another port on that side already has', () => {
    const ref = addCustomPort('main', 'osc1', 'input')!;
    expect(editCustomPort('main', ref, { name: 'freq' })).toBe(false);
    expect(node('osc1').inputs[1].name).toBe('in1');
  });

  it('a subgraph port cannot take a name the called graph’s interface already has (review: no duplicate graph-inputs)', () => {
    // lib/voice has a second graph-input `gate` the subgraph node does not show yet (out of sync)
    useStore.getState().updateGraph('lib/voice', (g) => ({
      ...g,
      nodes: [...g.nodes, gnode('gi2', 'graph-input', { inputs: [], outputs: [port('gate')], position: { x: 100, y: 120 } })],
    }));
    const ref = addCustomPort('main', 'voice1', 'input')!;
    expect(node('voice1').inputs[1].name).toBe('in1');
    expect(portNameProblem('main', ref, 'gate')).toMatch(/lib\/voice already has an input “gate”/);
    expect(editCustomPort('main', ref, { name: 'gate' }, { amend: true })).toBe(false);
    expect(docNow('lib/voice').nodes.filter((n) => n.outputs[0]?.name === 'gate')).toHaveLength(1);
    // its own mirror does not count as a clash (renaming back and forth, a description-only edit)
    expect(portNameProblem('main', ref, 'in1')).toBeNull();
    expect(editCustomPort('main', ref, { name: 'velocity' })).toBe(true);
    expect(docNow('lib/voice').nodes.map((n) => n.outputs[0]?.name ?? n.inputs[0]?.name)).toEqual(['note', 'audio', 'gate', 'velocity']);
  });

  it('cancelNewPort undoes the add while it is the latest edit, else removes the port', () => {
    const ref = addCustomPort('main', 'voice1', 'input')!;
    cancelNewPort('main', ref);
    expect(node('voice1').inputs).toHaveLength(1);
    expect(docNow('lib/voice').nodes).toHaveLength(2);
    const ref2 = addCustomPort('main', 'osc1', 'input')!;
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'later' }));
    cancelNewPort('main', ref2);
    expect(node('osc1').inputs).toHaveLength(1);
    expect(docNow().description).toBe('later');
  });
});

describe('customFlagsKey', () => {
  it('describes which ports are custom (defined by the type or by the subgraph target’s interface)', () => {
    addCustomPort('main', 'osc1', 'input');
    const s = useStore.getState();
    expect(customFlagsKey(s, 'main', 'osc1')).toBe('01|0');
    expect(customFlagsKey(s, 'main', 'voice1')).toBe('0|0');
    expect(customFlagsKey(s, 'main', 'note1')).toBe('|');
    expect(customFlagsKey(s, 'main', 'ghost')).toBe('');
  });

  it('follows the node type: promoting / removing a type port flips the flag (no stale cache)', () => {
    addCustomPort('main', 'osc1', 'input');
    expect(customFlagsKey(useStore.getState(), 'main', 'osc1')).toBe('01|0');
    useStore.getState().updateNodeType('audio/osc', (d) => ({ ...d, inputs: [...(d.inputs ?? []), { name: 'in1' }] }));
    expect(customFlagsKey(useStore.getState(), 'main', 'osc1')).toBe('00|0');
    useStore.getState().updateNodeType('audio/osc', (d) => ({ ...d, inputs: [] }));
    expect(customFlagsKey(useStore.getState(), 'main', 'osc1')).toBe('11|0');
  });

  it('perf: every node’s selector on one store change stays linear in the node count (review: was O(n²))', () => {
    const nodes = Array.from({ length: 1000 }, (_, i) => gnode(`n${i}`, 'audio/osc', { inputs: [port('freq'), port('x')], outputs: [port('signal')] }));
    seedStore({ main: { description: '', nodes } }, TYPES);
    const s = useStore.getState();
    // 20 store changes (a drag), each running the selector of all 1000 nodes
    const { ms, result } = cpuMs(() => {
      let key = '';
      for (let change = 0; change < 20; change++) for (const n of nodes) key = customFlagsKey(s, 'main', n.id);
      return key;
    });
    expect(result).toBe('01|0');
    expect(ms, `1000 nodes × 20 changes took ${ms.toFixed(1)} ms`).toBeLessThan(25);
  });
});

describe('promotePortToType (Add to node type defaults)', () => {
  it('appends the port (name + description) to the node type’s defaults; the port is then defined', () => {
    const ref = addCustomPort('main', 'osc1', 'input', { kind: 'connect', peer: { node: 'slider1', index: 1 } })!;
    expect(promoteProblem('main', ref)).toBeNull();
    expect(promotePortToType('main', ref)).toBe(true);
    const def = useStore.getState().nodeTypes['audio/osc'];
    expect(def.doc.inputs).toEqual([{ name: 'freq', description: 'Pitch in Hz' }, { name: 'element', description: 'Receives `element` from slider1 (ui/slider).' }]);
    expect(def.dirty).toBe(true);
    expect(customFlagsKey(useStore.getState(), 'main', 'osc1')).toBe('00|0');
  });

  it('is refused for special types, unknown types, defined and unnamed ports', () => {
    expect(promoteProblem('main', { node: 'voice1', side: 'input', index: 0 })).toMatch(/built-in/);
    expect(promoteProblem('main', { node: 'osc1', side: 'input', index: 0 })).toMatch(/already/);
    seedStore({ main: { description: '', nodes: [gnode('m', 'my/unknown', { inputs: [port('a'), port('')], outputs: [] })] } }, TYPES);
    expect(promoteProblem('main', { node: 'm', side: 'input', index: 0 })).toMatch(/unknown/i);
    expect(promotePortToType('main', { node: 'm', side: 'input', index: 0 })).toBe(false);
    seedStore({ main: { description: '', nodes: [gnode('o', 'audio/osc', { inputs: [port('')], outputs: [] })] } }, TYPES);
    expect(promoteProblem('main', { node: 'o', side: 'input', index: 0 })).toMatch(/name/);
  });
});
