/**
 * The agent's graph edits (spec §3.5): every operation at work, doing nothing and with an unknown name; what a batch does
 * around them; and as properties of random batches on the graphs every new project gets.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { GRAPH_EDIT_OPS, GraphEditError, MAX_GRAPH_EDIT_OPS, applyGraphEdit, type GraphEditResult } from './graphEdit';
import { findNode, getEdges, graphInterface, normalizeGraph } from './graph';
import { modelSize } from './graphLayout';
import { entityNameFromRelPath } from './names';
import { deepFreeze, invariantProblems, makeRng, type Rng } from './testHelpers';
import type { GraphDoc, GraphEditOp, NodeTypeDef, ProjectContext } from './types';
import { deepEqual } from './util';
import { validateProject } from './validate';
import { parseGraphYaml, parseNodeTypeYaml, serializeGraphYaml } from './yaml';

const TEMPLATE = join(__dirname, '../../templates/project');

function seeded(): ProjectContext {
  const read = <T>(dir: string, parse: (text: string, name: string) => { value: T }): Record<string, T> =>
    Object.fromEntries(
      readdirSync(join(TEMPLATE, dir), { recursive: true, encoding: 'utf8' }).flatMap((rel): [string, T][] => {
        const name = entityNameFromRelPath(rel);
        return name ? [[name, parse(readFileSync(join(TEMPLATE, dir, rel), 'utf8'), name).value]] : [];
      }),
    );
  return { graphs: read<GraphDoc>('graphs', parseGraphYaml), nodeTypes: read<NodeTypeDef>('nodes', parseNodeTypeYaml), main: 'main' };
}
const SEEDED = deepFreeze(seeded());

/** A small project: `main` calls `echo`, a map holds one idea about it. */
const PROJECT = deepFreeze(
  (() => {
    const { graphs, main } = applyGraphEdit({ graphs: { main: { description: 'the app', nodes: [] } }, nodeTypes: SEEDED.nodeTypes, main: 'main' }, [
      { op: 'create_graph', graph: 'echo', description: 'An echo' },
      { op: 'add_node', graph: 'echo', node: { id: 'in', type: 'graph-input', outputs: [{ name: 'signal' }], position: { x: 0, y: 0 } } },
      { op: 'add_node', graph: 'echo', node: { id: 'delay', type: 'audio/delay', action: 'warm', position: { x: 400, y: 0 } } },
      { op: 'add_node', graph: 'echo', node: { id: 'out', type: 'graph-output', inputs: [{ name: 'signal' }], position: { x: 800, y: 0 } } },
      { op: 'connect', graph: 'echo', from: 'in.signal', to: 'delay.signal' },
      { op: 'connect', graph: 'echo', from: 'delay.signal', to: 'out.signal' },
      { op: 'add_node', graph: 'main', node: { id: 'osc', type: 'audio/oscillator', action: 'a saw', position: { x: 0, y: 0 } } },
      { op: 'add_node', graph: 'main', node: { id: 'echo', type: 'subgraph', graph: 'echo', position: { x: 400, y: 0 } } },
      { op: 'add_node', graph: 'main', node: { id: 'vca', type: 'audio/gain', action: 'loudness', position: { x: 800, y: 0 } } },
      { op: 'add_node', graph: 'main', node: { id: 'app', type: 'output', position: { x: 1200, y: 0 } } },
      { op: 'connect', graph: 'main', from: 'osc.signal', to: 'echo.signal' },
      { op: 'connect', graph: 'main', from: 'echo.signal', to: 'vca.signal' },
      { op: 'create_graph', graph: 'maps/main', kind: 'map' },
      { op: 'add_node', graph: 'maps/main', node: { id: 'warm', type: 'idea', action: 'like tape', status: 'decision', became: ['main#echo', 'echo#delay', 'echo'] } },
    ]);
    return { graphs, main, nodeTypes: SEEDED.nodeTypes };
  })(),
);

const run = (ops: unknown, ctx: ProjectContext = PROJECT): GraphEditResult => applyGraphEdit(ctx, ops);
const one = (op: GraphEditOp | Record<string, unknown>, ctx?: ProjectContext) => run([op], ctx);
const node = (r: GraphEditResult, graph: string, id: string) => findNode(r.graphs[graph], id)!;
const wires = (g: GraphDoc) => getEdges(g).map((e) => `${e.source.node}.${findNode(g, e.source.node)!.outputs[e.source.index].name}>${e.target.node}.${findNode(g, e.target.node)!.inputs[e.target.index].name}`);
const names = (ports: { name: string }[]) => ports.map((p) => p.name);
function refused(ops: unknown, ctx?: ProjectContext, unreadable?: Record<string, string>): { message: string; hint?: string } {
  try {
    applyGraphEdit(ctx ?? PROJECT, ops, unreadable);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphEditError);
    const { message, hint } = e as GraphEditError;
    return { message, hint };
  }
  throw new Error('not refused');
}
const no = (op: Record<string, unknown>) => refused([op]).message;

describe('graphs', () => {
  it('create_graph', () => {
    const r = run([{ op: 'create_graph', graph: 'a/b', description: 'new' }, { op: 'create_graph', graph: 'maps/x', kind: 'map' }]);
    expect(r.graphs['a/b']).toEqual({ description: 'new', nodes: [] });
    expect(r.graphs['maps/x']).toEqual({ kind: 'map', description: '', nodes: [] });
    expect(r.changes).toEqual(['a/b', 'maps/x'].map((graph) => ({ graph, event: 'add', added: [], changed: [], removed: [] })));
    expect(refused([{ op: 'create_graph', graph: 'echo' }])).toMatchObject({ message: 'op 1 (create_graph): there is already a graph "echo"' });
    expect(no({ op: 'create_graph', graph: '../x' })).toContain('cannot be the name of a graph');
    expect(no({ op: 'create_graph', graph: 'synth/aux' })).toContain('reserved device name');
    expect(no({ op: 'create_graph', graph: 'x', kind: 'app' })).toContain('"kind" must be "map"');
  });

  it('set_graph', () => {
    const r = one({ op: 'set_graph', graph: 'main', description: 'a synth' });
    expect(r.graphs.main.description).toBe('a synth');
    expect(r.changes).toEqual([{ graph: 'main', event: 'change', added: [], changed: [], removed: [] }]);
    const same = one({ op: 'set_graph', graph: 'main', description: 'the app' });
    expect(same.changes).toEqual([]);
    expect(same.graphs.main).toBe(PROJECT.graphs.main);
    expect(refused([{ op: 'set_graph', graph: 'nope', description: '' }])).toEqual({ message: 'op 1 (set_graph): there is no graph "nope"', hint: 'The graphs: echo, main, maps/main. A new one starts with create_graph.' });
  });

  it('rename_graph: calls, map links and the main graph follow', () => {
    const r = run([{ op: 'rename_graph', graph: 'echo', to: 'fx/echo' }, { op: 'rename_graph', graph: 'main', to: 'synth' }]);
    expect(Object.keys(r.graphs).sort()).toEqual(['fx/echo', 'maps/main', 'synth']);
    expect(node(r, 'synth', 'echo').graph).toBe('fx/echo');
    expect(node(r, 'maps/main', 'warm').became).toEqual(['synth#echo', 'fx/echo#delay', 'fx/echo']);
    expect(r.main).toBe('synth');
    expect(r.changes.map((c) => `${c.event} ${c.graph}`)).toEqual(['change maps/main', 'add fx/echo', 'add synth', 'unlink echo', 'unlink main']);
    expect(r.diagnostics).toEqual([]); // what was there before is not new under another name
    expect(one({ op: 'rename_graph', graph: 'echo', to: 'echo' }).changes).toEqual([]);
    expect(no({ op: 'rename_graph', graph: 'echo', to: 'main' })).toContain('there is already a graph "main"');
    expect(no({ op: 'rename_graph', graph: 'nope', to: 'x' })).toContain('no graph "nope"');
  });

  it('delete_graph: not the main graph, not one that is still called', () => {
    expect(refused([{ op: 'delete_graph', graph: 'echo' }])).toEqual({ message: 'the edit would break the project', hint: 'main: Subgraph node "echo" calls unknown graph "echo"' });
    const r = run([{ op: 'delete_graph', graph: 'echo' }, { op: 'remove_node', graph: 'main', id: 'echo' }]);
    expect(r.graphs.echo).toBeUndefined();
    expect(r.changes).toEqual([
      { graph: 'main', event: 'change', added: [], changed: ['osc', 'vca'], removed: ['echo'] },
      { graph: 'echo', event: 'unlink', added: [], changed: [], removed: ['in', 'delay', 'out'] },
    ]);
    expect(r.diagnostics.map((d) => `${d.graph} ${d.code}`)).toEqual(Array(3).fill('maps/main map-link-missing')); // became: a node, a node of the graph, the graph
    expect(no({ op: 'delete_graph', graph: 'main' })).toContain('is the main graph');
    expect(no({ op: 'delete_graph', graph: 'nope' })).toContain('no graph "nope"');
    expect(run([{ op: 'create_graph', graph: 'x' }, { op: 'delete_graph', graph: 'x' }]).changes).toEqual([]);
  });
});

describe('nodes', () => {
  it('add_node: the ports of its type, a free id, the fields', () => {
    const r = one({ op: 'add_node', graph: 'main', node: { type: 'ui/slider', action: 'Volume', label: 'Vol', outputs: [{ name: 'extra', description: 'more' }, { name: 'value', description: 'loud' }] } });
    const n = node(r, 'main', 'slider1');
    expect(n).toMatchObject({ type: 'ui/slider', action: 'Volume', label: 'Vol' });
    expect(names(n.outputs)).toEqual([...names(SEEDED.nodeTypes['ui/slider'].outputs!), 'extra']);
    expect(n.outputs.find((p) => p.name === 'value')!.description).toBe('loud');
    expect(n.outputs.at(-1)).toEqual({ name: 'extra', connection: [], description: 'more' });
    expect(r.changes).toEqual([{ graph: 'main', event: 'change', added: ['slider1'], changed: [], removed: [] }]);
  });

  it('add_node: a graph input or output is named by its one port', () => {
    const r = run([
      { op: 'add_node', graph: 'echo', node: { id: 'wet', type: 'graph-input', outputs: [{ name: 'wet', description: 'how much' }] } },
      { op: 'add_node', graph: 'echo', node: { id: 'panel', type: 'graph-output', inputs: [{ name: 'element' }] } },
    ]);
    expect(node(r, 'echo', 'wet')).toMatchObject({ inputs: [], outputs: [{ name: 'wet', description: 'how much' }] });
    const call = node(r, 'main', 'echo');
    expect([names(call.inputs), names(call.outputs)]).toEqual([['signal', 'wet'], ['signal', 'element']]);
    expect(wires(r.graphs.main)).toEqual(wires(PROJECT.graphs.main));
    expect(no({ op: 'add_node', graph: 'echo', node: { type: 'graph-input', inputs: [{ name: 'x' }] } })).toContain('exactly one port, an output');
    expect(no({ op: 'add_node', graph: 'echo', node: { type: 'graph-input', outputs: [{ name: 'x' }, { name: 'y' }] } })).toContain('exactly one port');
  });

  it('add_node: what is refused', () => {
    const add = (n: Record<string, unknown>, graph = 'main') => refused([{ op: 'add_node', graph, node: n }]);
    expect(add({ id: 'osc', type: 'ui/slider' }).message).toBe('op 1 (add_node): "main" already has a node "osc"');
    expect(add({ id: '1x', type: 'ui/slider' }).message).toContain('cannot be the id of a node');
    expect(add({ type: 'ui/slidr' })).toMatchObject({ message: 'op 1 (add_node): there is no node type "ui/slidr"', hint: expect.stringContaining('ui/slider') });
    expect(add({ type: 'idea' }).hint).toContain('"kind": "map"');
    expect(add({ type: 'ui/slider' }, 'maps/main').message).toContain('is a map and cannot hold');
    expect(add({ type: 'subgraph' }).message).toContain('"node.graph" is missing');
    expect(add({ type: 'subgraph', graph: 'nope' }).message).toContain('there is no graph "nope" to call');
    expect(add({ type: 'ui/slider', graph: 'echo' }).message).toContain('"graph" is for a node of type "subgraph"');
    expect(add({ type: 'ui/slider', function: 'x' }).message).toContain('"function" is for a node of type "freeform"');
    expect(add({ type: 'ui/slider', status: 'idea' }).message).toContain('"status" is for an "idea" in a map');
    expect(add({ type: 'ui/slider', inputs: [{ name: 'x', connection: 'osc.signal' }] })).toMatchObject({ hint: expect.stringContaining('connect') });
    expect(add({ type: 'ui/slider', inputs: [{ name: '#1' }] }).message).toContain('cannot be the name of a port');
    expect(add({ type: 'subgraph', graph: 'echo', inputs: [{ name: 'more' }] })).toMatchObject({ message: expect.stringContaining('are those of the graph it calls'), hint: expect.stringContaining('graph-input') });
    expect(add({ type: 'comment', inputs: [{ name: 'x' }] }).message).toContain('a comment has no ports');
    expect(add({ type: 'idea', inputs: [{ name: 'x' }] }, 'maps/main').message).toContain('an idea has');
    expect(add({ type: 'ui/slider', size: { width: 1, height: 1 } })).toMatchObject({ message: 'op 1 (add_node): unknown field "node.size"', hint: expect.stringContaining('Its fields: type, id, action') });
    expect(refused([{ op: 'add_node', graph: 'echo', node: { type: 'subgraph', graph: 'main' } }]).message).toBe('the edit would break the project');
  });

  it('add_node: freeform has its own definition', () => {
    const r = one({ op: 'add_node', graph: 'main', node: { id: 'rain', type: 'freeform', function: 'Makes rain', outputs: [{ name: 'signal' }] } });
    expect(node(r, 'main', 'rain')).toMatchObject({ function: 'Makes rain', approach: '', outputs: [{ name: 'signal' }] });
  });

  it('set_node: fields, null removes one', () => {
    const r = run([{ op: 'set_node', graph: 'main', id: 'osc', set: { action: 'a sine', label: 'Osc' } }]);
    expect(node(r, 'main', 'osc')).toMatchObject({ action: 'a sine', label: 'Osc', position: { x: 0, y: 0 } });
    const back = run([{ op: 'set_node', graph: 'main', id: 'osc', set: { label: null, action: null } }], { ...PROJECT, graphs: r.graphs });
    expect(node(back, 'main', 'osc').action).toBe('');
    expect(node(back, 'main', 'osc')).not.toHaveProperty('label');
    expect(one({ op: 'set_node', graph: 'main', id: 'osc', set: { action: 'a saw' } }).changes).toEqual([]);
    expect(one({ op: 'set_node', graph: 'main', id: 'osc', set: {} }).changes).toEqual([]);
    expect(refused([{ op: 'set_node', graph: 'main', id: 'nope', set: {} }])).toEqual({ message: 'op 1 (set_node): "main" has no node "nope"', hint: 'Its nodes: osc, echo, vca, app.' });
    expect(refused([{ op: 'set_node', graph: 'main', id: 'osc', set: { outputs: [] } }]).hint).toContain('set_port');
    expect(refused([{ op: 'set_node', graph: 'main', id: 'osc', set: { type: 'x' } }]).hint).toContain('set_type');
    expect(no({ op: 'set_node', graph: 'main', id: 'echo', set: { graph: null } })).toContain('cannot be removed');
  });

  it('set_node: position null places it again; an idea keeps its links in order', () => {
    const r = one({ op: 'set_node', graph: 'main', id: 'vca', set: { position: null } });
    expect(node(r, 'main', 'vca').position).toEqual({ x: 780, y: expect.any(Number) });
    const m = run([{ op: 'set_node', graph: 'maps/main', id: 'warm', set: { status: 'question', became: ['echo', 'echo', 'main#vca'] } }]);
    expect(node(m, 'maps/main', 'warm')).toMatchObject({ status: 'question', became: ['echo', 'main#vca'] });
    expect(node(one({ op: 'set_node', graph: 'maps/main', id: 'warm', set: { became: [] } }), 'maps/main', 'warm')).not.toHaveProperty('became');
    expect(no({ op: 'set_node', graph: 'maps/main', id: 'warm', set: { became: ['a b'] } })).toContain('"set.became" must be a list like');
    expect(no({ op: 'set_node', graph: 'maps/main', id: 'warm', set: { status: 'done' } })).toContain('"idea", "question", "decision"');
  });

  it('set_node: a subgraph node that calls another graph gets its ports', () => {
    const r = run([
      { op: 'create_graph', graph: 'reverb' },
      { op: 'add_node', graph: 'reverb', node: { type: 'graph-output', inputs: [{ name: 'signal' }] } },
      { op: 'set_node', graph: 'main', id: 'echo', set: { graph: 'reverb' } },
    ]);
    expect(node(r, 'main', 'echo')).toMatchObject({ graph: 'reverb', inputs: [], outputs: [{ name: 'signal', connection: ['vca.signal'] }] });
    expect(wires(r.graphs.main)).toEqual(['echo.signal>vca.signal']);
  });

  it('set_type: wires of ports with the same name stay, a wired port without one stays as a port of its own', () => {
    const r = run([
      { op: 'add_node', graph: 'main', node: { id: 'knob', type: 'ui/slider' } },
      { op: 'connect', graph: 'main', from: 'knob.value', to: 'vca.gain' },
      { op: 'set_type', graph: 'main', id: 'vca', type: 'audio/filter' },
    ]);
    const vca = node(r, 'main', 'vca');
    const own = names(SEEDED.nodeTypes['audio/filter'].inputs!);
    expect(names(vca.inputs)).toEqual([...own, 'gain']);
    expect(wires(r.graphs.main)).toEqual(expect.arrayContaining(['echo.signal>vca.signal', 'knob.value>vca.gain']));
    expect(vca.action).toBe('loudness');
    expect(names(node(one({ op: 'set_type', graph: 'main', id: 'vca', type: 'audio/filter' }), 'main', 'vca').inputs)).toEqual(own);
    expect(one({ op: 'set_type', graph: 'main', id: 'vca', type: 'audio/gain' }).changes).toEqual([]);
    expect(no({ op: 'set_type', graph: 'main', id: 'vca', type: 'nope' })).toContain('no node type "nope"');
    expect(no({ op: 'set_type', graph: 'main', id: 'nope', type: 'audio/gain' })).toContain('has no node "nope"');
    expect(no({ op: 'set_type', graph: 'main', id: 'echo', type: 'audio/gain' })).toContain('is a "subgraph" node and cannot become');
    expect(no({ op: 'set_type', graph: 'main', id: 'vca', type: 'comment' })).toContain('cannot become');
  });

  it('set_type to freeform and back loses no text', () => {
    const r = run([
      { op: 'set_type', graph: 'main', id: 'vca', type: 'freeform' },
      { op: 'set_node', graph: 'main', id: 'vca', set: { function: 'my text' } },
    ]);
    expect(node(r, 'main', 'vca')).toMatchObject({ type: 'freeform', function: 'my text', approach: '' });
    expect(wires(r.graphs.main)).toContain('echo.signal>vca.signal');
    const back = node(one({ op: 'set_type', graph: 'main', id: 'vca', type: 'audio/gain' }, { ...PROJECT, graphs: r.graphs }), 'main', 'vca');
    expect(back.function).toBe('my text');
    expect(back).not.toHaveProperty('approach');
  });

  it('rename_node: wires and map links follow', () => {
    const r = one({ op: 'rename_node', graph: 'main', id: 'echo', to: 'tape' });
    expect(wires(r.graphs.main)).toEqual(['osc.signal>tape.signal', 'tape.signal>vca.signal']);
    expect(node(r, 'maps/main', 'warm').became).toEqual(['main#tape', 'echo#delay', 'echo']);
    expect(one({ op: 'rename_node', graph: 'main', id: 'echo', to: 'echo' }).changes).toEqual([]);
    expect(no({ op: 'rename_node', graph: 'main', id: 'echo', to: 'osc' })).toContain('already has a node "osc"');
    expect(no({ op: 'rename_node', graph: 'main', id: 'nope', to: 'x' })).toContain('has no node "nope"');
  });

  it('remove_node: its wires go, and with a graph input the port of every caller', () => {
    const r = one({ op: 'remove_node', graph: 'echo', id: 'in' });
    expect(node(r, 'main', 'echo').inputs).toEqual([]);
    expect(wires(r.graphs.main)).toEqual(['echo.signal>vca.signal']);
    expect(r.changes.map((c) => c.graph)).toEqual(['echo', 'main']);
    expect(no({ op: 'remove_node', graph: 'main', id: 'nope' })).toContain('has no node "nope"');
  });
});

describe('ports and wires', () => {
  it('set_port: adds, renames with its wires, describes', () => {
    const added = one({ op: 'set_port', graph: 'main', id: 'vca', side: 'input', port: 'pan', description: '-1 to 1' });
    expect(node(added, 'main', 'vca').inputs.at(-1)).toEqual({ name: 'pan', connection: [], description: '-1 to 1' });
    const renamed = one({ op: 'set_port', graph: 'main', id: 'osc', side: 'output', port: 'signal', name: 'wave' });
    expect(wires(renamed.graphs.main)).toContain('osc.wave>echo.signal');
    expect(node(one({ op: 'set_port', graph: 'main', id: 'osc', side: 'output', port: '#0', description: 'x' }), 'main', 'osc').outputs[0].description).toBe('x');
    expect(one({ op: 'set_port', graph: 'main', id: 'osc', side: 'output', port: 'signal' }).changes).toEqual([]);
    expect(refused([{ op: 'set_port', graph: 'main', id: 'osc', side: 'output', port: 'sgnal', name: 'wave' }])).toEqual({ message: 'op 1 (set_port): node "osc" in "main" has no output "sgnal"', hint: 'Its outputs: signal.' });
    expect(no({ op: 'set_port', graph: 'main', id: 'vca', side: 'input', port: 'gain', name: 'signal' })).toContain('already has an input "signal"');
    expect(no({ op: 'set_port', graph: 'main', id: 'echo', side: 'input', port: 'more' })).toContain('are those of the graph it calls');
    expect(no({ op: 'set_port', graph: 'main', id: 'echo', side: 'input', port: 'signal', name: 'dry' })).toContain('are those of the graph it calls');
    expect(no({ op: 'set_port', graph: 'main', id: 'vca', side: 'left', port: 'x' })).toContain('"side" must be "input" or "output"');
  });

  it('set_port on a graph input renames the port of every caller, wires and all', () => {
    const r = one({ op: 'set_port', graph: 'echo', id: 'in', side: 'output', port: 'signal', name: 'dry' });
    expect(wires(r.graphs.main)).toEqual(['osc.signal>echo.dry', 'echo.signal>vca.signal']);
    expect(names(graphInterface(r.graphs.echo).inputs)).toEqual(['dry']);
    expect(no({ op: 'set_port', graph: 'echo', id: 'in', side: 'output', port: 'more' })).toContain('has no output "more"');
  });

  it('a graph input or output that is replaced within the batch: every caller keeps its wires, in their order', () => {
    const swap: GraphEditOp[] = [
      { op: 'remove_node', graph: 'echo', id: 'in' },
      { op: 'add_node', graph: 'main', node: { id: 'note', type: 'comment', action: 'between the two' } },
      { op: 'add_node', graph: 'echo', node: { id: 'dry', type: 'graph-input', outputs: [{ name: 'signal' }] } },
    ];
    const r = run(swap);
    expect(r.graphs.main.nodes.filter((n) => n.id !== 'note')).toEqual(PROJECT.graphs.main.nodes);
    expect(r.diagnostics.filter((d) => d.code === 'wires-removed')).toEqual([]);
    // under another name first, and with the calling node renamed meanwhile
    const later = run([
      { op: 'remove_node', graph: 'echo', id: 'in' },
      { op: 'rename_node', graph: 'main', id: 'osc', to: 'saw' },
      { op: 'rename_node', graph: 'main', id: 'echo', to: 'tape' },
      { op: 'add_node', graph: 'echo', node: { id: 'dry', type: 'graph-input', outputs: [{ name: 'x' }] } },
      { op: 'set_port', graph: 'echo', id: 'dry', side: 'output', port: 'x', name: 'signal' },
    ]);
    expect(wires(later.graphs.main)).toEqual(['saw.signal>tape.signal', 'tape.signal>vca.signal']);
    expect(later.diagnostics.filter((d) => d.code === 'wires-removed')).toEqual([]);

    const pages = run([
      ...['a', 'b', 'c'].map((id): GraphEditOp => ({ op: 'add_node', graph: 'echo', node: { id, type: 'graph-output', inputs: [{ name: id }] } })),
      ...['c', 'a', 'b'].map((id): GraphEditOp => ({ op: 'connect', graph: 'main', from: `echo.${id}`, to: 'app.content' })),
    ]);
    const ctx = { ...PROJECT, graphs: pages.graphs };
    const back = run(
      [
        ...['a', 'c'].map((id): GraphEditOp => ({ op: 'remove_node', graph: 'echo', id })),
        ...['a', 'c'].map((id): GraphEditOp => ({ op: 'add_node', graph: 'echo', node: { id, type: 'graph-output', inputs: [{ name: id }] } })),
      ],
      ctx,
    );
    expect(node(back, 'main', 'app').inputs.find((p) => p.name === 'content')!.connection).toEqual(['echo.c', 'echo.a', 'echo.b']);
  });

  it('wires of callers that went with a port are told; not those whose node the batch removed', () => {
    const gone = { op: 'remove_node', graph: 'echo', id: 'in' };
    const told = (ops: unknown) => run(ops).diagnostics.filter((d) => d.code === 'wires-removed');
    expect(told([gone])).toEqual([
      expect.objectContaining({ severity: 'warning', graph: 'main', node: 'echo', port: { side: 'input', index: -1, name: 'signal' }, message: '"echo" has no input "signal" any more: the wire osc.signal → echo.signal in "main" is gone' }),
    ]);
    expect(told([gone, { op: 'rename_graph', graph: 'main', to: 'start' }])[0]).toMatchObject({ graph: 'start' });
    expect(told([gone, { op: 'remove_node', graph: 'main', id: 'osc' }])).toEqual([]);
    expect(told([gone, { op: 'remove_node', graph: 'main', id: 'echo' }])).toEqual([]);
    // a wire the agent took away itself does not come back with the port
    const own = run([{ op: 'disconnect', graph: 'main', from: 'osc.signal', to: 'echo.signal' }, gone, { op: 'add_node', graph: 'echo', node: { id: 'dry', type: 'graph-input', outputs: [{ name: 'signal' }] } }]);
    expect(wires(own.graphs.main)).toEqual(['echo.signal>vca.signal']);
    expect(own.diagnostics.filter((d) => d.code === 'wires-removed')).toEqual([]);
  });

  it('remove_port', () => {
    const r = one({ op: 'remove_port', graph: 'main', id: 'osc', side: 'output', port: 'signal' });
    expect(wires(r.graphs.main)).toEqual(['echo.signal>vca.signal']);
    expect(no({ op: 'remove_port', graph: 'main', id: 'osc', side: 'output', port: 'nope' })).toContain('has no output "nope"');
    expect(no({ op: 'remove_port', graph: 'echo', id: 'in', side: 'output', port: 'signal' })).toContain('exactly one port');
    expect(no({ op: 'remove_port', graph: 'main', id: 'echo', side: 'input', port: 'signal' })).toContain('are those of the graph it calls');
  });

  it('connect and disconnect: both ends', () => {
    const r = run([{ op: 'disconnect', graph: 'main', from: 'osc.signal', to: 'echo.signal' }, { op: 'connect', graph: 'main', from: 'osc.signal', to: 'vca.signal' }]);
    expect(node(r, 'main', 'osc').outputs[0].connection).toEqual(['vca.signal']);
    expect(node(r, 'main', 'vca').inputs.find((p) => p.name === 'signal')!.connection).toEqual(['echo.signal', 'osc.signal']);
    expect(one({ op: 'connect', graph: 'main', from: 'osc.signal', to: 'echo.signal' }).changes).toEqual([]);
    expect(refused([{ op: 'set_graph', graph: 'main', description: 'x' }, { op: 'connect', graph: 'main', from: 'osc.sound', to: 'vca.signal' }])).toEqual({ message: 'op 2 (connect): node "osc" in "main" has no output "sound"', hint: 'Its outputs: signal.' });
    expect(refused([{ op: 'connect', graph: 'main', from: 'vca.gain', to: 'osc.signal' }]).hint).toContain('"gain" is an input: wires go from an output to an input.');
    expect(no({ op: 'connect', graph: 'main', from: 'osc', to: 'vca.signal' })).toContain('"osc" is not "node.port"');
    expect(no({ op: 'connect', graph: 'main', from: 'nope.signal', to: 'vca.signal' })).toContain('has no node "nope"');
    expect(refused([{ op: 'disconnect', graph: 'main', from: 'osc.signal', to: 'vca.signal' }])).toEqual({ message: 'op 1 (disconnect): "osc.signal" is not wired to "vca.signal" in "main"', hint: 'Wired to "vca.signal": echo.signal.' });
  });

  it('order: the same wires in a new order', () => {
    const both = one({ op: 'connect', graph: 'main', from: 'osc.signal', to: 'vca.signal' });
    const ctx = { ...PROJECT, graphs: both.graphs };
    const r = one({ op: 'order', graph: 'main', to: 'vca.signal', from: ['osc.signal', 'echo.signal'] }, ctx);
    expect(node(r, 'main', 'vca').inputs.find((p) => p.name === 'signal')!.connection).toEqual(['osc.signal', 'echo.signal']);
    expect(one({ op: 'order', graph: 'main', to: 'vca.signal', from: ['echo.signal', 'osc.signal'] }, ctx).changes).toEqual([]);
    for (const from of [['osc.signal'], ['osc.signal', 'osc.signal'], ['osc.signal', 'echo.signal', 'osc.signal'], []]) {
      expect(refused([{ op: 'order', graph: 'main', to: 'vca.signal', from }], ctx).message).toContain('must list every wire of "vca.signal" once');
    }
  });

  it('extract: a part becomes a graph of its own, and map links to its nodes follow', () => {
    const r = one({ op: 'extract', graph: 'echo', nodes: ['delay'], to: 'echo/line' });
    expect(node(r, 'echo', 'line1')).toMatchObject({ type: 'subgraph', graph: 'echo/line' });
    expect(wires(r.graphs.echo)).toEqual(['in.signal>line1.signal', 'line1.signal>out.signal']);
    expect(r.graphs['echo/line'].nodes.map((n) => n.type).sort()).toEqual(['audio/delay', 'graph-input', 'graph-output']);
    expect(node(r, 'maps/main', 'warm').became).toEqual(['main#echo', 'echo/line#delay', 'echo']);
    expect(no({ op: 'extract', graph: 'echo', nodes: ['in', 'delay'], to: 'x' })).toContain('"in" is a "graph-input" node and stays');
    expect(no({ op: 'extract', graph: 'echo', nodes: ['nope'], to: 'x' })).toContain('has no node "nope"');
    expect(no({ op: 'extract', graph: 'echo', nodes: [], to: 'x' })).toContain('"nodes" is empty');
    expect(no({ op: 'extract', graph: 'echo', nodes: ['delay'], to: 'main' })).toContain('already a graph');
  });

  it('extract: nodes of the same batch get their places in the new graph', () => {
    const r = run([
      { op: 'add_node', graph: 'main', node: { id: 'a', type: 'ui/slider' } },
      { op: 'add_node', graph: 'main', node: { id: 'b', type: 'ui/label' } },
      { op: 'extract', graph: 'main', nodes: ['a', 'b'], to: 'panel' },
    ]);
    expect([...r.graphs.panel.nodes, node(r, 'main', 'panel1')].every((n) => n.position)).toBe(true);
    expect(overlapping(r.graphs.panel, new Set(['a', 'b']))).toEqual([]);
  });

  it('tidy: lays the graph out again', () => {
    const r = one({ op: 'tidy', graph: 'main' });
    expect(r.graphs.main.nodes.map((n) => n.position!.x)).toEqual([0, 410, 820, 820].map((x) => (x === 820 ? expect.any(Number) : x)));
    expect(one({ op: 'tidy', graph: 'main' }, { ...PROJECT, graphs: r.graphs }).changes).toEqual([]);
    expect(run([{ op: 'create_graph', graph: 'x' }, { op: 'tidy', graph: 'x' }]).graphs.x.nodes).toEqual([]);
  });
});

describe('the batch', () => {
  it('refuses what is not a list of operations', () => {
    for (const ops of [undefined, null, {}, 'x']) expect(refused(ops).message).toBe('"ops" must be a list of operations');
    expect(refused([]).message).toBe('"ops" is empty');
    expect(refused(Array.from({ length: MAX_GRAPH_EDIT_OPS + 1 }, () => ({ op: 'tidy', graph: 'main' }))).message).toContain('too many for one batch (at most 200)');
    expect(run(Array.from({ length: MAX_GRAPH_EDIT_OPS }, () => ({ op: 'set_graph', graph: 'main', description: 'x' }))).changes).toHaveLength(1);
    expect(refused([7]).message).toBe('op 1: an operation must be an object (got 7)');
    expect(refused([{ graph: 'main' }]).message).toBe('op 1: "op" is missing');
    expect(refused([{ op: 'paint', graph: 'main' }])).toEqual({ message: 'op 1: unknown operation "paint"', hint: `The operations: ${GRAPH_EDIT_OPS.join(', ')}.` });
    expect(refused([{ op: 'constructor', graph: 'main' }]).message).toBe('op 1: unknown operation "constructor"');
    expect(refused([{ op: 'tidy' }]).message).toBe('op 1 (tidy): "graph" is missing');
    expect(refused([{ op: 'connect', graph: 'main', form: 'osc.signal', to: 'vca.signal' }])).toEqual({ message: 'op 1 (connect): unknown field "form"', hint: 'Its fields: from, to.' });
    expect(refused([{ op: 'connect', graph: 'main', to: 'vca.signal' }]).message).toBe('op 1 (connect): "from" is missing');
    expect(refused([JSON.parse('{"op":"tidy","graph":"main","__proto__":{"a":1}}')]).message).toContain('unknown field "__proto__"');
    expect(one({ op: 'create_graph', graph: 'x', description: null, kind: null }).graphs.x).toEqual({ description: '', nodes: [] });
  });

  it('does not touch the project it is given, also when a later operation fails', () => {
    // PROJECT is frozen: a write would throw something else
    expect(refused([{ op: 'remove_node', graph: 'main', id: 'osc' }, { op: 'delete_graph', graph: 'main' }]).message).toContain('op 2 (delete_graph)');
  });

  it('a graph that cannot be read is not rewritten, neither directly nor as a caller', () => {
    const broken = { main: 'graphs/main.yml' };
    const message = expect.stringContaining('fix graphs/main.yml first');
    expect(refused([{ op: 'set_graph', graph: 'main', description: 'x' }], PROJECT, broken)).toMatchObject({ message });
    expect(refused([{ op: 'remove_node', graph: 'echo', id: 'in' }], PROJECT, broken)).toMatchObject({ message });
    expect(refused([{ op: 'rename_graph', graph: 'echo', to: 'x' }], PROJECT, broken)).toMatchObject({ message });
    expect(refused([{ op: 'create_graph', graph: 'gone' }], PROJECT, { gone: 'graphs/gone.yml' })).toMatchObject({ message: expect.stringContaining('fix graphs/gone.yml first') });
    expect(applyGraphEdit(PROJECT, [{ op: 'set_node', graph: 'echo', id: 'delay', set: { action: 'x' } }], broken).changes).toHaveLength(1);
  });

  it('errors that were there block nothing; one more of a kind refuses the batch', () => {
    const main = { ...PROJECT.graphs.main, nodes: [...PROJECT.graphs.main.nodes, { id: 'old', type: 'gone/type', action: 'x', inputs: [], outputs: [] }] };
    const ctx = { ...PROJECT, graphs: { ...PROJECT.graphs, main } };
    expect(one({ op: 'set_node', graph: 'main', id: 'osc', set: { action: 'x' } }, ctx).changes).toHaveLength(1);
    expect(refused([{ op: 'add_node', graph: 'echo', node: { type: 'graph-input', outputs: [{ name: 'signal' }] } }], ctx)).toEqual({ message: 'the edit would break the project', hint: expect.stringContaining('echo: Two graph inputs are named "signal"') });
  });

  it('tells the new problems only, also in a graph that calls a changed one', () => {
    const r = one({ op: 'add_node', graph: 'main', node: { id: 'silent', type: 'ui/label' } });
    expect(r.diagnostics.map((d) => `${d.code} ${d.node}`)).toEqual(['empty-action silent']);
  });

  it('a wire listed on one side only is completed by any operation on its graph', () => {
    const main = { ...PROJECT.graphs.main, nodes: PROJECT.graphs.main.nodes.map((n) => (n.id === 'osc' ? { ...n, outputs: [{ name: 'signal', connection: [] }] } : n)) };
    const r = one({ op: 'set_node', graph: 'main', id: 'vca', set: { label: 'x' } }, { ...PROJECT, graphs: { ...PROJECT.graphs, main } });
    expect(node(r, 'main', 'osc').outputs[0].connection).toEqual(['echo.signal']);
  });

  it('the echo example on the seeded synth: filter → echo → vca, the caller gets the ports, no new problem', () => {
    const graph = 'examples/synth';
    const r = run(
      [
        { op: 'create_graph', graph: 'echo', description: 'Echo with its own controls' },
        { op: 'add_node', graph: 'echo', node: { id: 'in', type: 'graph-input', action: 'The dry sound', outputs: [{ name: 'signal' }] } },
        { op: 'add_node', graph: 'echo', node: { id: 'delay', type: 'audio/delay', action: 'A warm, dark echo' } },
        { op: 'add_node', graph: 'echo', node: { id: 'amount', type: 'ui/slider', action: 'How much echo, 0 to 100 %' } },
        { op: 'add_node', graph: 'echo', node: { id: 'out', type: 'graph-output', action: 'Dry sound and echo', inputs: [{ name: 'signal' }] } },
        { op: 'add_node', graph: 'echo', node: { id: 'panel', type: 'graph-output', action: 'The slider', inputs: [{ name: 'element' }] } },
        { op: 'connect', graph: 'echo', from: 'in.signal', to: 'delay.signal' },
        { op: 'connect', graph: 'echo', from: 'amount.value', to: 'delay.mix' },
        { op: 'connect', graph: 'echo', from: 'delay.signal', to: 'out.signal' },
        { op: 'connect', graph: 'echo', from: 'amount.element', to: 'panel.element' },
        { op: 'add_node', graph, node: { id: 'echo', type: 'subgraph', graph: 'echo' } },
        { op: 'disconnect', graph, from: 'filter.signal', to: 'vca.signal' },
        { op: 'connect', graph, from: 'filter.signal', to: 'echo.signal' },
        { op: 'connect', graph, from: 'echo.signal', to: 'vca.signal' },
        { op: 'connect', graph, from: 'echo.element', to: 'app.content' },
      ],
      SEEDED,
    );
    const synth = wires(r.graphs[graph]);
    expect(synth).toEqual(expect.arrayContaining(['filter.signal>echo.signal', 'echo.signal>vca.signal', 'echo.element>app.content']));
    expect(synth).not.toContain('filter.signal>vca.signal');
    expect(r.diagnostics).toEqual([]);
    expect(overlapping(r.graphs.echo, new Set(r.graphs.echo.nodes.map((n) => n.id)))).toEqual([]);
  });
});

/** Pairs that overlap at the model's size, of which at least one is in `ids`. */
function overlapping(g: GraphDoc, ids: ReadonlySet<string>): string[] {
  const boxes = g.nodes.map((n) => ({ id: n.id, ...n.position!, ...modelSize(n) }));
  return boxes.flatMap((a, i) =>
    boxes.slice(i + 1).flatMap((b) => ((ids.has(a.id) || ids.has(b.id)) && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height ? [`${a.id} ${b.id}`] : [])),
  );
}

describe('properties', () => {
  it('50 random additions to each seeded graph overlap nothing and move nothing', () => {
    for (const [name, doc] of Object.entries(SEEDED.graphs)) {
      const rng = makeRng(name.length * 31 + doc.nodes.length);
      let ctx: ProjectContext = SEEDED;
      const types = ['ui/slider', 'audio/gain', 'ui/label', 'audio/mixer'];
      const ids: string[] = [];
      while (ids.length < 50) {
        const ops: GraphEditOp[] = [];
        const batch = 1 + rng.int(8);
        for (let k = 0; k < batch && ids.length < 50; k++) {
          const id = `new${ids.length}`;
          const type = rng.pick(types);
          ops.push({ op: 'add_node', graph: name, node: { id, type, action: 'x' } });
          const peers = [...ctx.graphs[name].nodes, ...ids.slice(-3).flatMap((p) => findNode(ctx.graphs[name], p) ?? [])];
          const source = rng.pick(peers);
          const input = SEEDED.nodeTypes[type].inputs?.[0]?.name;
          if (source.outputs.length && input && rng.chance(0.7)) ops.push({ op: 'connect', graph: name, from: `${source.id}.#0`, to: `${id}.${input}` });
          ids.push(id);
        }
        ctx = { ...ctx, graphs: applyGraphEdit(ctx, ops).graphs };
      }
      expect(overlapping(ctx.graphs[name], new Set(ids)), name).toEqual([]);
      for (const n of doc.nodes) expect(findNode(ctx.graphs[name], n.id)!.position, `${name} ${n.id}`).toEqual(n.position);
    }
  });

  it('random batches: canonical graphs, no new error, no existing node moves, and what is read back is the same', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const rng = makeRng(seed);
      let ctx: ProjectContext = deepFreeze({ ...PROJECT, graphs: { ...PROJECT.graphs, 'examples/synth': SEEDED.graphs['examples/synth'] } });
      for (let round = 0; round < 25; round++) {
        const ops = Array.from({ length: 1 + rng.int(4) }, () => randomOp(rng, ctx));
        let r: GraphEditResult;
        try {
          r = applyGraphEdit(ctx, ops);
        } catch (e) {
          expect(e, `seed ${seed}: ${JSON.stringify(ops)}`).toBeInstanceOf(GraphEditError);
          continue;
        }
        const where = `seed ${seed} round ${round}: ${JSON.stringify(ops)}`;
        const errors = (c: ProjectContext) => validateProject(c).filter((d) => d.severity === 'error').length;
        expect(errors({ ...ctx, graphs: r.graphs, main: r.main }), where).toBeLessThanOrEqual(errors(ctx));
        const renamed = ops.some((o) => ['rename_node', 'rename_graph', 'remove_node', 'delete_graph', 'extract', 'tidy'].includes(o.op) || (o.op === 'set_node' && o.set.position !== undefined));
        for (const [name, g] of Object.entries(r.graphs)) {
          if (g === ctx.graphs[name]) continue;
          expect(normalizeGraph(g), where).toBe(g);
          expect(invariantProblems(g, new Set()), where).toEqual([]);
          expect(deepEqual(parseGraphYaml(serializeGraphYaml(g), name).value, g), where).toBe(true);
          expect(g.nodes.every((n) => n.position), where).toBe(true);
          if (!renamed) for (const n of ctx.graphs[name]?.nodes ?? []) expect(findNode(g, n.id)!.position, where).toEqual(n.position);
        }
        for (const caller of Object.values(r.graphs)) {
          for (const n of caller.nodes.filter((x) => x.type === 'subgraph')) {
            const { inputs, outputs } = graphInterface(r.graphs[n.graph!]);
            expect([names(n.inputs), names(n.outputs)], where).toEqual([names(inputs), names(outputs)]);
          }
        }
        if (r.changes.length) for (const o of ops) seen.add(o.op);
        ctx = deepFreeze({ ...ctx, graphs: r.graphs, main: r.main });
      }
    }
    expect([...seen].sort()).toEqual([...GRAPH_EDIT_OPS].sort());
  });
});

function randomOp(rng: Rng, ctx: ProjectContext): GraphEditOp {
  const graph = rng.pick(Object.keys(ctx.graphs));
  const doc = ctx.graphs[graph];
  const ids = [...doc.nodes.map((n) => n.id), 'ghost'];
  const id = rng.pick(ids);
  const n = findNode(doc, id);
  const fresh = `x${rng.int(1000)}`;
  const side = rng.chance(0.5) ? 'input' : 'output';
  const port = (nodeId: string, s: 'input' | 'output') => {
    const ports = (s === 'input' ? findNode(doc, nodeId)?.inputs : findNode(doc, nodeId)?.outputs) ?? [];
    return ports.length ? rng.pick(ports).name : 'none';
  };
  const op = rng.pick(GRAPH_EDIT_OPS);
  switch (op) {
    case 'create_graph':
      return { op, graph: fresh, ...(rng.chance(0.3) ? { kind: 'map' as const } : {}) };
    case 'set_graph':
      return { op, graph, description: fresh };
    case 'rename_graph':
      return { op, graph, to: fresh };
    case 'delete_graph':
    case 'tidy':
      return { op, graph };
    case 'add_node': {
      const type = rng.pick(['ui/slider', 'audio/gain', 'graph-input', 'graph-output', 'freeform', 'comment', 'subgraph', 'idea']);
      const target = rng.pick(Object.keys(ctx.graphs));
      return { op, graph, node: { type, action: fresh, ...(type === 'subgraph' ? { graph: target } : {}), ...(type === 'graph-input' ? { outputs: [{ name: fresh }] } : {}), ...(type === 'freeform' ? { inputs: [{ name: 'a' }], outputs: [{ name: 'b' }] } : {}) } };
    }
    case 'set_node':
      return { op, graph, id, set: rng.pick([{ action: fresh }, { label: fresh }, { label: null }, { position: { x: rng.int(900), y: 5 } }, { position: null }]) };
    case 'set_type':
      return { op, graph, id, type: rng.pick(['audio/filter', 'ui/label', 'freeform']) };
    case 'rename_node':
      return { op, graph, id, to: fresh };
    case 'remove_node':
      return { op, graph, id };
    case 'set_port':
      return { op, graph, id, side, port: rng.chance(0.5) ? port(id, side) : fresh, ...(rng.chance(0.5) ? { name: `n${fresh}` } : { description: fresh }) };
    case 'remove_port':
      return { op, graph, id, side, port: port(id, side) };
    case 'connect':
    case 'disconnect': {
      const to = rng.pick(ids);
      const wire = getEdges(doc)[0];
      if (op === 'disconnect' && wire) return { op, graph, from: `${wire.source.node}.#${wire.source.index}`, to: `${wire.target.node}.#${wire.target.index}` };
      return { op, graph, from: `${id}.${port(id, 'output')}`, to: `${to}.${port(to, 'input')}` };
    }
    case 'order': {
      const input = doc.nodes.flatMap((x) => x.inputs.map((p) => ({ to: `${x.id}.${p.name}`, from: [...p.connection].reverse() }))).sort((a, b) => b.from.length - a.from.length)[0];
      return { op, graph, to: input?.to ?? 'a.b', from: input?.from ?? [] };
    }
    case 'extract':
      return { op, graph, nodes: [...new Set([id, rng.pick(ids)])].filter((x) => x !== 'ghost' || n === undefined), to: fresh };
  }
}
