import { Draft, SIDES, indexNodes, isPortIndex, opposite, relinkNode, sameEndpoint, sameStrings } from './graphDraft';
import { deepFreeze, mkGraph, mkNode, rawWire } from './testHelpers';
import type { GraphDoc } from './types';

function g(): GraphDoc {
  return deepFreeze(
    rawWire(mkGraph([mkNode('a', 't', ['i'], ['o', '']), mkNode('b', 't', ['x', ''], [])]), ['a.o', 'b.x'], ['a.#1', 'b.#1']),
  );
}

describe('helpers', () => {
  it('opposite / isPortIndex / sameEndpoint', () => {
    expect(opposite('input')).toBe('output');
    expect(opposite('output')).toBe('input');
    const ports = [{ name: 'a', connection: [] }];
    expect(isPortIndex(ports, 0)).toBe(true);
    expect(isPortIndex(ports, 1)).toBe(false);
    expect(isPortIndex(ports, -1)).toBe(false);
    expect(isPortIndex(ports, 0.5)).toBe(false);
    expect(sameEndpoint({ node: 'a', index: 1 }, { node: 'a', index: 1 })).toBe(true);
    expect(sameEndpoint(null, { node: 'a', index: 1 })).toBe(false);
  });

  it('indexNodes maps each id to its first node', () => {
    expect([...indexNodes([mkNode('a', 't'), mkNode('b', 't'), mkNode('a', 't')])]).toEqual([
      ['a', 0],
      ['b', 1],
    ]);
  });

  it('SIDES / sameStrings', () => {
    expect(SIDES).toEqual(['input', 'output']);
    expect(sameStrings([], [])).toBe(true);
    expect(sameStrings(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameStrings(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameStrings(['a'], ['a', 'a'])).toBe(false);
  });

  it('relinkNode keeps the port part verbatim', () => {
    expect(relinkNode('a.b.c', 'z')).toBe('z.b.c');
    expect(relinkNode(' a.#1 ', 'z')).toBe('z.#1');
    expect(relinkNode('garbage', 'z')).toBeNull();
  });
});

describe('Draft', () => {
  it('finish() returns the original graph when nothing was edited', () => {
    const graph = g();
    expect(new Draft(graph).finish()).toBe(graph);
  });

  it('finish() returns the original graph when edits cancel out', () => {
    const graph = g();
    const d = new Draft(graph);
    const a = d.edit('a')!;
    a.outputs[0].connection.push('tmp.x');
    a.outputs[0].connection.pop();
    expect(d.finish()).toBe(graph);
  });

  it('shares untouched nodes and copies edited ones', () => {
    const graph = g();
    const d = new Draft(graph);
    d.edit('a')!.inputs[0].name = 'renamed';
    const out = d.finish();
    expect(out).not.toBe(graph);
    expect(out.nodes[1]).toBe(graph.nodes[1]);
    expect(out.nodes[0].inputs[0].name).toBe('renamed');
    expect(graph.nodes[0].inputs[0].name).toBe('i');
  });

  it('edit() clones a node only once', () => {
    const d = new Draft(g());
    expect(d.edit('a')).toBe(d.edit('a'));
    expect(d.edit('nope')).toBeUndefined();
  });

  it('resolve / format / hasLink', () => {
    const d = new Draft(g());
    expect(d.resolve('b.x', 'output')).toEqual({ node: 'b', index: 0 });
    expect(d.resolve('b.#1', 'output')).toEqual({ node: 'b', index: 1 });
    expect(d.resolve('b.x', 'input')).toBeNull(); // b has no outputs
    expect(d.resolve('zz.x', 'output')).toBeNull();
    expect(d.format('b', 'input', 1)).toBe('b.#1');
    expect(d.format('a', 'output', 0)).toBe('a.o');
    expect(d.hasLink({ node: 'a', side: 'output', index: 1 }, { node: 'b', index: 1 })).toBe(true);
    expect(d.hasLink({ node: 'a', side: 'output', index: 1 }, { node: 'b', index: 0 })).toBe(false);
  });

  it('ensureLink / unlink / retarget keep positions and avoid duplicates', () => {
    const graph = g();
    const d = new Draft(graph);
    const holder = { node: 'b', side: 'input' as const, index: 0 };
    d.ensureLink(holder, { node: 'a', index: 0 }); // already there
    d.ensureLink(holder, { node: 'a', index: 1 });
    expect(d.get('b')!.inputs[0].connection).toEqual(['a.o', 'a.#1']);
    d.retarget(holder, { node: 'a', index: 0 }, { node: 'a', index: 1 }); // merge: already linked
    expect(d.get('b')!.inputs[0].connection).toEqual(['a.#1']);
    d.unlink(holder, { node: 'a', index: 1 });
    expect(d.get('b')!.inputs[0].connection).toEqual([]);
  });

  it('linksTo finds holders on the opposite side', () => {
    const d = new Draft(g());
    expect(d.linksTo({ node: 'b', index: 1 }, 'input')).toEqual([{ node: 'a', side: 'output', index: 1 }]);
  });

  it('restructurePorts rewrites peers and drops links to removed ports', () => {
    const d = new Draft(g());
    const b = d.get('b')!;
    d.restructurePorts('b', 'input', [{ port: b.inputs[1], from: 1 }]);
    const out = d.finish();
    expect(out.nodes[0].outputs[0].connection).toEqual([]);
    expect(out.nodes[0].outputs[1].connection).toEqual(['b.#0']);
  });

  it('append / removeWhere / replaceAt keep the id index current', () => {
    const graph = g();
    const d = new Draft(graph);
    d.append(mkNode('c', 't'));
    expect(d.indexOf('c')).toBe(2);
    d.removeWhere((n) => n.id === 'a');
    expect(d.indexOf('b')).toBe(0);
    expect(d.has('a')).toBe(false);
    d.replaceAt(0, { ...d.nodes[0], id: 'bb' });
    expect(d.has('bb')).toBe(true);
    expect(d.has('b')).toBe(false);
    expect(graph.nodes.map((n) => n.id)).toEqual(['a', 'b']);
  });

  it('symmetrize adds back-links only for the given ids', () => {
    const graph = mkGraph([mkNode('a', 't', [], ['o']), mkNode('b', 't', ['i'], []), mkNode('c', 't', ['i'], [])]);
    graph.nodes[0].outputs[0].connection.push('b.i', 'c.i');
    const d = new Draft(graph);
    d.symmetrize(new Set(['b']));
    const out = d.finish();
    expect(out.nodes[1].inputs[0].connection).toEqual(['a.o']);
    expect(out.nodes[2].inputs[0].connection).toEqual([]);
  });

  it('restructurePorts revives dangling peer links that fit the new ports (canonical text + back-link)', () => {
    const graph = mkGraph([mkNode('a', 't', ['i'], []), mkNode('b', 't', [], ['o'])]);
    graph.nodes[0].inputs[0].connection.push('b.#1', 'b.nope');
    const d = new Draft(deepFreeze(graph));
    const b = d.get('b')!;
    d.restructurePorts('b', 'output', [{ port: b.outputs[0], from: 0 }, { port: { name: 'new', connection: [] }, from: null }]);
    const out = d.finish();
    expect(out.nodes[0].inputs[0].connection).toEqual(['b.new', 'b.nope']);
    expect(out.nodes[1].outputs[1].connection).toEqual(['a.i']);
  });

  it('restructurePorts does not link back to a shadowed duplicate-id holder', () => {
    const graph = mkGraph([mkNode('a', 't', ['i'], []), mkNode('b', 't', [], ['o']), mkNode('a', 't', ['i'], [])]);
    graph.nodes[2].inputs[0].connection.push('b.new');
    const d = new Draft(deepFreeze(graph));
    d.restructurePorts('b', 'output', [{ port: d.get('b')!.outputs[0], from: 0 }, { port: { name: 'new', connection: [] }, from: null }]);
    expect(d.finish().nodes[1].outputs[1].connection).toEqual([]);
  });

  it('settleLinks respells and completes links held by or naming the id; others are untouched', () => {
    const graph = mkGraph([mkNode('a', 't', ['i'], ['o']), mkNode('b', 't', ['x'], ['y']), mkNode('c', 't', ['z'], [])]);
    graph.nodes[0].inputs[0].connection.push('b.#0', 'b.y', 'ghost.q'); // held by a: #0 respelled, duplicate merged
    graph.nodes[2].inputs[0].connection.push('a.#0'); // names a: respelled + back-link
    graph.nodes[1].inputs[0].connection.push('c.#9'); // unrelated dangling link: untouched
    const d = new Draft(deepFreeze(graph));
    d.settleLinks(new Set(['a']));
    const out = d.finish();
    expect(out.nodes[0].inputs[0].connection).toEqual(['b.y', 'ghost.q']);
    expect(out.nodes[0].outputs[0].connection).toEqual(['c.z']);
    expect(out.nodes[1].outputs[0].connection).toEqual(['a.i']);
    expect(out.nodes[2].inputs[0].connection).toEqual(['a.o']);
    expect(out.nodes[1].inputs[0].connection).toEqual(['c.#9']);
  });

  it('settleLinks on a settled graph changes nothing (same reference)', () => {
    const graph = g();
    const d = new Draft(graph);
    d.settleLinks(new Set(['a']));
    d.settleLinks(new Set(['b', 'nope']));
    d.settleLinks(new Set());
    expect(d.finish()).toBe(graph);
  });
});
