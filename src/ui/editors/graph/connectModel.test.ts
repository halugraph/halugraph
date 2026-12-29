import { connect, type GraphDoc } from '../../../shared';
import { connectTargets, firstPort, portName, wireCount } from './connectModel';
import { gnode, port } from './test-utils';

function doc(): GraphDoc {
  let g: GraphDoc = {
    description: '',
    nodes: [
      gnode('s1'),
      gnode('s2', 'ui/slider', { label: 'Volume' }),
      gnode('note', 'comment', { inputs: [], outputs: [] }),
      gnode('app', 'output', { inputs: [port('content'), port('')], outputs: [] }),
    ],
  };
  g = connect(g, { node: 's1', index: 1 }, { node: 'app', index: 0 });
  return g;
}

describe('connectTargets', () => {
  it('lists the ports of the other side of every node, the own node last, and marks the wired ones', () => {
    const out = connectTargets(doc(), { node: 's1', side: 'output', index: 1 }, '');
    expect(out.map((t) => t.node)).toEqual(['s2', 'app', 's1']);
    expect(out[0]).toMatchObject({ title: 'Volume', self: false, ports: [{ index: 0, name: 'min', wire: null }, { index: 1, name: 'max', wire: null }] });
    expect(out[1].ports[0].wire).toMatch(/s1/);
    expect(out[1].ports[1].wire).toBeNull();
    expect(out[2].self).toBe(true);
  });

  it('from an input it lists outputs; a node without any is left out unless it can get a new port', () => {
    const out = connectTargets(doc(), { node: 'app', side: 'input', index: 0 }, '');
    expect(out.map((t) => t.node)).toEqual(['s1', 's2', 'app']);
    expect(out[0].ports.map((p) => [p.name, p.wire !== null])).toEqual([['value', false], ['element', true]]);
    expect(out[2]).toMatchObject({ ports: [], canAdd: true });
  });

  it('searches the title, the id, the type and the port names', () => {
    const from = { node: 's1', side: 'output', index: 0 } as const;
    expect(connectTargets(doc(), from, 'volu').map((t) => t.node)).toEqual(['s2']);
    expect(connectTargets(doc(), from, ' CONTENT ')).toMatchObject([{ node: 'app', ports: [{ name: 'content' }], canAdd: false }]);
    expect(connectTargets(doc(), from, 'output').map((t) => t.node)).toEqual(['app']);
    expect(connectTargets(doc(), from, 'zzz')).toEqual([]);
  });
});

describe('the port to start from', () => {
  it('is the first output, else the first input', () => {
    expect(firstPort(gnode('a'))).toEqual({ node: 'a', side: 'output', index: 0 });
    expect(firstPort(gnode('a', 'output', { outputs: [] }))).toEqual({ node: 'a', side: 'input', index: 0 });
    expect(firstPort(gnode('a', 'comment', { inputs: [], outputs: [] }))).toBeNull();
  });
  it('unnamed ports have a number; wires are counted per port', () => {
    expect(portName('  ', 'input', 1)).toBe('input 2');
    expect(portName('x', 'input', 1)).toBe('x');
    expect(wireCount(doc(), { node: 'app', side: 'input', index: 0 })).toBe(1);
    expect(wireCount(doc(), { node: 'app', side: 'input', index: 1 })).toBe(0);
  });
});
