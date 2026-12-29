import { coerceGraphDoc, coerceGraphNode } from './coerce';
import { customPortFlags, acceptsCustomPorts, declaredPorts } from './customPorts';
import {
  addNode,
  copyNodes,
  createNode,
  extractSubgraph,
  normalizeGraph,
  pasteNodes,
  renameGraphReferences,
  renameTypeReferences,
  syncSubgraphPorts,
} from './graph';
import { graphInterface } from './graphQuery';
import {
  IDEA_DEF,
  IDEA_STATUSES,
  MAP_TYPES,
  formatMapLink,
  ideaStatus,
  isBuiltInType,
  isMap,
  isMapNode,
  moveNodesInMapLinks,
  nodeTypeIn,
  parseMapLink,
  renameNodeInMapLinks,
  typeFits,
} from './maps';
import { resolveGraph } from './resolve';
import { TRICKY_STRINGS, clone, deepFreeze, invariantProblems, makeRng, mkGraph, mkNode, rawWire } from './testHelpers';
import { SPECIAL_TYPES, type Diagnostic, type GraphDoc, type GraphNode, type NodeTypeDef, type ProjectContext } from './types';
import { validateGraph, validateNodeType, validateProject } from './validate';
import { parseGraphYaml, serializeGraphYaml } from './yaml';

const idea = (id: string, rest: Partial<GraphNode> = {}) => mkNode(id, 'idea', ['from'], ['to'], { action: `thought ${id}`, ...rest });
const map = (...nodes: GraphNode[]): GraphDoc => ({ kind: 'map', description: '', nodes });

/** A node type of the project's own that happens to be called `idea`. */
const OWN_IDEA: NodeTypeDef = { function: 'A light bulb on the page', approach: '', deliverables: '', preconditions: '', inputs: [{ name: 'on' }], outputs: [{ name: 'element' }] };

const codes = (ds: Diagnostic[]) => ds.map((d) => `${d.severity} ${d.code}`);

describe('one rule decides what an idea is', () => {
  it('only a node of type idea in a graph of kind map', () => {
    expect(isMap(map())).toBe(true);
    expect(isMap(mkGraph([]))).toBe(false);
    expect(isMap(undefined)).toBe(false);
    expect(isMapNode(map(), { type: 'idea' })).toBe(true);
    expect(isMapNode(mkGraph([]), { type: 'idea' })).toBe(false);
    expect(isMapNode(map(), { type: 'subgraph' })).toBe(false);
    expect(SPECIAL_TYPES).not.toContain('idea');
  });

  it('the definition in a map is halugraph’s own, elsewhere the project’s', () => {
    expect(nodeTypeIn(map(), 'idea', { idea: OWN_IDEA })).toBe(IDEA_DEF);
    expect(nodeTypeIn(mkGraph([]), 'idea', { idea: OWN_IDEA })).toBe(OWN_IDEA);
    expect(nodeTypeIn(mkGraph([]), 'idea', {})).toBeUndefined();
    expect(nodeTypeIn(map(), 'constructor', {})).toBeUndefined();
    expect(validateNodeType(IDEA_DEF, 'idea')).toEqual([]);
  });

  it('built-in types and what fits', () => {
    expect(isBuiltInType(map(), 'idea')).toBe(true);
    expect(isBuiltInType(mkGraph([]), 'idea')).toBe(false);
    expect(isBuiltInType(undefined, 'output')).toBe(true);
    for (const type of MAP_TYPES) expect(typeFits(map(), type)).toBe(true);
    for (const type of ['output', 'freeform', 'ui/slider']) expect(typeFits(map(), type)).toBe(false);
    expect(typeFits(mkGraph([]), 'ui/slider')).toBe(true);
    expect(ideaStatus({})).toBe('idea');
    expect(ideaStatus({ status: 'decision' })).toBe('decision');
  });
});

describe('links of became', () => {
  it('reads graph#node and graph; graph names may hold dots and slashes', () => {
    expect(parseMapLink('main#echo')).toEqual({ graph: 'main', node: 'echo' });
    expect(parseMapLink('synth/v1.2')).toEqual({ graph: 'synth/v1.2' });
    for (const link of ['main#echo', 'synth/v1.2', 'a/b#c-d']) expect(formatMapLink(parseMapLink(link)!)).toBe(link);
  });

  it.each(['', '#echo', 'main#', 'main#a#b', 'main#a.b', '../x', 'a b', '__proto__', 'main#__proto__'])('%j is not a link', (link) => {
    expect(parseMapLink(link)).toBeNull();
  });

  it('a graph rename changes calls and links, and only what it must', () => {
    const g = deepFreeze(
      map(idea('a', { became: ['main', 'main#x', 'main2', 'lib/main#x', 'not a link'] }), idea('b'), mkNode('s', 'subgraph', ['from'], ['to'], { graph: 'main' })),
    );
    const next = renameGraphReferences(g, 'main', 'app');
    expect(next.nodes[0].became).toEqual(['app', 'app#x', 'main2', 'lib/main#x', 'not a link']);
    expect(next.nodes[1]).toBe(g.nodes[1]);
    expect(next.nodes[2].graph).toBe('app');
    expect(renameGraphReferences(g, 'other', 'app')).toBe(g);
  });

  it('a node rename and a move follow; two links that become one are merged', () => {
    const g = deepFreeze(map(idea('a', { became: ['main#x', 'main#y', 'echo#x', 'main'] })));
    expect(renameNodeInMapLinks(g, 'main', 'x', 'z').nodes[0].became).toEqual(['main#z', 'main#y', 'echo#x', 'main']);
    expect(renameNodeInMapLinks(g, 'nope', 'x', 'z')).toBe(g);
    expect(moveNodesInMapLinks(g, 'main', ['x', 'y'], 'echo').nodes[0].became).toEqual(['echo#x', 'echo#y', 'main']);
  });

  it('a graph that is not a map is never touched', () => {
    const g = deepFreeze(mkGraph([mkNode('a', 'idea', [], [], { extra: { became: ['main'] } })]));
    expect(renameGraphReferences(g, 'main', 'app')).toBe(g);
    expect(moveNodesInMapLinks(g, 'main', ['a'], 'x')).toBe(g);
  });

  it('renaming the project’s own type idea leaves the ideas of maps alone', () => {
    const inMap = deepFreeze(map(idea('a')));
    expect(renameTypeReferences(inMap, 'idea', 'ui/bulb')).toBe(inMap);
    expect(renameTypeReferences(mkGraph([idea('a')]), 'idea', 'ui/bulb').nodes[0].type).toBe('ui/bulb');
  });
});

const EXAMPLE = `kind: map
description: What we want and what we decided
nodes:
  - id: warm-echo
    type: idea
    label: Warm echo
    action: The echo should sound like tape, because the synth is already clean.
    position: { x: 40, y: 40 }
    status: decision
    became:
      - main#echo
      - echo
    inputs:
      - name: from
        connection: ""
    outputs:
      - name: to
        connection: ""
`;

describe('the file format', () => {
  it('reads and writes the example of the spec byte for byte', () => {
    const { value, diagnostics } = parseGraphYaml(EXAMPLE);
    expect(diagnostics).toEqual([]);
    expect(value).toEqual({
      kind: 'map',
      description: 'What we want and what we decided',
      nodes: [
        {
          id: 'warm-echo',
          type: 'idea',
          label: 'Warm echo',
          action: 'The echo should sound like tape, because the synth is already clean.',
          position: { x: 40, y: 40 },
          status: 'decision',
          became: ['main#echo', 'echo'],
          inputs: [{ name: 'from', connection: [] }],
          outputs: [{ name: 'to', connection: [] }],
        },
      ],
    });
    expect(serializeGraphYaml(value)).toBe(EXAMPLE);
  });

  it('a graph without kind: map keeps kind, status and became as unknown keys, byte for byte', () => {
    for (const kind of ['', 'kind: patch\n', 'kind:\n  - map\n', 'kind: Map\n', 'Kind: something\n']) {
      const text = `description: x
nodes:
  - id: a
    type: idea
    action: hi
    inputs: []
    outputs: []
    status: decision
    owner: me
    became: main#echo
    Status: other
${kind}`;
      const { value } = parseGraphYaml(text);
      expect(value.kind).toBeUndefined();
      expect(value.nodes[0].status).toBeUndefined();
      expect(value.nodes[0].extra).toEqual({ status: 'decision', owner: 'me', became: 'main#echo', Status: 'other' });
      expect(serializeGraphYaml(value)).toBe(text);
    }
  });

  it('keys match in any letter case, one link may be a plain string, empty links go', () => {
    const { value } = parseGraphYaml('Kind: map\nnodes:\n  - {id: a, type: idea, Status: question, BECAME: " main#x "}\n  - {id: b, type: idea, became: [x, "", x]}\n');
    expect(value.kind).toBe('map');
    expect(value.extra).toBeUndefined();
    expect(value.nodes[0]).toMatchObject({ status: 'question', became: ['main#x'] });
    expect(value.nodes[0].extra).toBeUndefined();
    expect(value.nodes[1].became).toEqual(['x']);
  });

  it('the exact spelling wins and the other stays', () => {
    const { value } = parseGraphYaml('KIND: other\nkind: map\nnodes:\n  - {id: a, type: idea, Status: question, status: decision}\n');
    expect(value).toMatchObject({ kind: 'map', extra: { KIND: 'other' } });
    expect(value.nodes[0]).toMatchObject({ status: 'decision', extra: { Status: 'question' } });
    expect(parseGraphYaml(serializeGraphYaml(value)).value).toEqual(value);
    expect(parseGraphYaml('kind: other\nKind: map\n').value.kind).toBeUndefined();
  });

  it('what cannot be read is kept in the file', () => {
    const text = 'kind: map\nnodes:\n  - {id: a, type: idea, status: maybe, became: {x: 1}}\n  - {id: b, type: idea, status: [idea], became: [main, [x]]}\n  - {id: c, type: idea, status: ~, became: ""}\n';
    const { value } = parseGraphYaml(text);
    expect(value.nodes.map((n) => n.extra)).toEqual([{ status: 'maybe', became: { x: 1 } }, { status: ['idea'], became: ['main', ['x']] }, { status: null, became: '' }]);
    expect(value.nodes.every((n) => n.status === undefined && n.became === undefined)).toBe(true);
    expect(parseGraphYaml(serializeGraphYaml(value)).value).toEqual(value);
  });

  it('round trip: random maps', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = makeRng(seed);
      const nodes = Array.from({ length: 1 + r.int(5) }, (_, i) => {
        const n = r.chance(0.8) ? idea(`n${i}`, { action: r.pick(TRICKY_STRINGS) }) : mkNode(`n${i}`, r.pick(MAP_TYPES));
        if (r.chance(0.6)) n.status = r.pick(IDEA_STATUSES);
        if (r.chance(0.5)) n.became = r.pick([['main'], ['main#a', 'x/y.z'], ['2026'], ['not a link', '#']]);
        if (r.chance(0.3)) n.extra = { owner: r.pick(TRICKY_STRINGS), ...(n.status ? { Status: 'question' } : {}) };
        return n;
      });
      const g: GraphDoc = { kind: 'map', description: r.pick(TRICKY_STRINGS), nodes, ...(r.chance(0.3) ? { extra: { Kind: 'patch', version: 2 } } : {}) };
      const text = serializeGraphYaml(g);
      expect(parseGraphYaml(text).value, `seed ${seed}`).toEqual(g);
      expect(serializeGraphYaml(parseGraphYaml(text).value)).toBe(text);
      expect(coerceGraphDoc(g)).toEqual(g);
    }
  });
});

describe('untrusted JSON', () => {
  it('fields count in a map only', () => {
    const node = { id: 'a', type: 'idea', status: 'decision', became: ['main'] };
    expect(coerceGraphDoc({ kind: 'map', nodes: [node] })).toMatchObject({ kind: 'map', nodes: [{ status: 'decision', became: ['main'] }] });
    const program = coerceGraphDoc({ nodes: [node] });
    expect('kind' in program).toBe(false);
    expect('status' in program.nodes[0] || 'became' in program.nodes[0]).toBe(false);
    expect(coerceGraphDoc({ kind: 'patch', nodes: [] })).toEqual({ description: '', nodes: [] });
    expect(coerceGraphNode({ id: 'a', status: 'nope', became: 7 }, true)).toMatchObject({ became: ['7'] });
  });

  it('a window that does not know maps sends the fields in extra: nothing is lost', () => {
    const old = { description: '', nodes: [{ id: 'a', type: 'idea', action: 'x', inputs: [], outputs: [], extra: { status: 'decision', became: 'main#echo' } }], extra: { kind: 'map' } };
    expect(coerceGraphDoc(old)).toEqual({ kind: 'map', description: '', nodes: [{ id: 'a', type: 'idea', action: 'x', inputs: [], outputs: [], status: 'decision', became: ['main#echo'] }] });
  });

  it('copy and paste: ideas keep their status in a map and lose it elsewhere', () => {
    const g = map(idea('a1', { status: 'question', became: ['main'] }));
    const clip = copyNodes(g, ['a1']);
    expect(pasteNodes(g, clip, { x: 1, y: 1 }).graph).toMatchObject({ kind: 'map', nodes: [{}, { status: 'question', became: ['main'] }] });
    const pasted = pasteNodes(mkGraph([]), clip, { x: 0, y: 0 }).graph;
    expect('status' in pasted.nodes[0]).toBe(false);
  });
});

describe('nesting', () => {
  it('a map always offers from and to, then its own graph inputs and outputs', () => {
    expect(graphInterface(map())).toEqual({ inputs: IDEA_DEF.inputs, outputs: IDEA_DEF.outputs });
    const g = map(mkNode('i', 'graph-input', [], ['mood']), mkNode('j', 'graph-input', [], ['from']), mkNode('o', 'graph-output', ['plan'], []));
    const iface = graphInterface(g);
    expect(iface.inputs.map((p) => p.name)).toEqual(['from', 'mood']);
    expect(iface.outputs.map((p) => p.name)).toEqual(['to', 'plan']);
    // a copy: nobody can change the definition through it
    iface.inputs[0].name = 'x';
    expect(IDEA_DEF.inputs![0].name).toBe('from');
  });

  it('subgraph nodes and ideas have declared ports', () => {
    const g = map(idea('a'), mkNode('s', 'subgraph', ['from'], ['to'], { graph: 'maps/sound' }));
    const ctx = { graphs: { 'maps/main': g, 'maps/sound': map() }, nodeTypes: { idea: OWN_IDEA } };
    for (const n of g.nodes) expect(customPortFlags(n, 'input', declaredPorts(n, ctx, g))).toEqual([false]);
    expect(customPortFlags(g.nodes[0], 'input', declaredPorts(g.nodes[0], ctx))).toEqual([true]);
    expect(acceptsCustomPorts('idea')).toBe(true);
    expect(acceptsCustomPorts('idea', g)).toBe(false);
  });

  it('extract out of a map makes a map with a matching subgraph node', () => {
    const g = rawWire(
      map(idea('a'), idea('b'), idea('c'), idea('d')),
      ['a.to', 'b.from'],
      ['a.to', 'c.from'],
      ['b.to', 'c.from'],
      ['c.to', 'd.from'],
    );
    const { parent, child, subgraphNodeId } = extractSubgraph(deepFreeze(g), ['b', 'c'], 'maps/sound');
    expect(parent.kind).toBe('map');
    expect(child.kind).toBe('map');
    const sub = parent.nodes.find((n) => n.id === subgraphNodeId)!;
    expect(sub.inputs).toEqual([{ name: 'from', connection: [] }, { name: 'a', connection: ['a.to'] }]);
    expect(sub.outputs).toEqual([{ name: 'to', connection: [] }, { name: 'c', connection: ['d.from'] }]);
    expect(syncSubgraphPorts(parent, subgraphNodeId, graphInterface(child))).toBe(parent);
    for (const x of [parent, child]) {
      expect(invariantProblems(x, new Set())).toEqual([]);
      expect(normalizeGraph(x)).toBe(x);
    }
    expect(validateProject({ graphs: { 'maps/main': parent, 'maps/sound': child }, nodeTypes: {} }).filter((d) => d.code !== 'empty-action')).toEqual([]);
  });

  it('extract: an idea called from does not take the map’s own port', () => {
    const g = rawWire(map(idea('from'), idea('b')), ['from.to', 'b.from']);
    const { parent, child, subgraphNodeId } = extractSubgraph(g, ['b'], 'x');
    expect(parent.nodes.find((n) => n.id === subgraphNodeId)!.inputs.map((p) => p.name)).toEqual(['from', 'from2']);
    expect(graphInterface(child).inputs.map((p) => p.name)).toEqual(['from', 'from2']);
  });

  it('extract out of any other graph is as before', () => {
    const g = rawWire(mkGraph([mkNode('a', 'x', [], ['out']), mkNode('b', 'x', ['in'], [])]), ['a.out', 'b.in']);
    const { parent, child } = extractSubgraph(g, ['b'], 'part');
    expect('kind' in parent || 'kind' in child).toBe(false);
    expect(parent.nodes[1].inputs).toEqual([{ name: 'in', connection: ['a.out'] }]);
  });
});

describe('resolving', () => {
  it('an idea gets the built-in definition, status and became; the graph says that it is a map', () => {
    const g = map(idea('a', { status: 'decision', became: ['main'] }));
    const r = resolveGraph('m', { graphs: { m: g, main: mkGraph([]) }, nodeTypes: { idea: OWN_IDEA } });
    expect(r.kind).toBe('map');
    expect(r.nodes[0]).toMatchObject({ definition: IDEA_DEF, status: 'decision', became: ['main'] });
    expect(r.nodes[0].definition).not.toBe(IDEA_DEF);
    expect(r.nodes[0].inputs[0].custom).toBeUndefined();
    const program = resolveGraph('main', { graphs: { main: mkGraph([idea('a')]) }, nodeTypes: { idea: OWN_IDEA } });
    expect('kind' in program).toBe(false);
    expect(program.nodes[0].definition).toEqual(OWN_IDEA);
  });
});

describe('validation', () => {
  const run = (g: GraphDoc, extra: Partial<ProjectContext> = {}) => validateGraph(g, 'm', { nodeTypes: {}, ...extra, graphs: { m: g, ...extra.graphs } });

  it('a map with everything it may hold is clean, with or without a type idea in the project', () => {
    const g = map(
      createNode('idea', IDEA_DEF, { id: 'a', action: 'x' }),
      mkNode('c', 'comment'),
      mkNode('i', 'graph-input', [], ['mood']),
      mkNode('o', 'graph-output', ['plan'], []),
      mkNode('s', 'subgraph', ['from'], ['to'], { graph: 'maps/x' }),
    );
    for (const nodeTypes of [{}, { idea: OWN_IDEA }] as Record<string, NodeTypeDef>[]) expect(run(g, { nodeTypes, graphs: { 'maps/x': map() } })).toEqual([]);
  });

  it('map-mix: a node of the app in a map, once per node', () => {
    const nodeTypes = { 'ui/slider': OWN_IDEA };
    const g = map(...['ui/slider', 'output', 'freeform', 'no/such'].map((type, i) => mkNode(`n${i}`, type, [], [], { action: 'x', function: 'y' })));
    expect(codes(run(g, { nodeTypes })).filter((c) => c.startsWith('error'))).toEqual(Array(4).fill('error map-mix'));
  });

  it('map-mix: calls between the two kinds, in both directions', () => {
    const calls = (graph: string) => mkNode('s', 'subgraph', [], [], { graph });
    for (const [from, to, bad] of [
      [map(calls('t')), mkGraph([]), true],
      [mkGraph([calls('t')]), map(), true],
      [mkGraph([calls('t')]), mkGraph([]), false],
      [map(mkNode('s', 'subgraph', ['from'], ['to'], { graph: 't' })), map(), false],
    ] as const) {
      expect(codes(run(from, { graphs: { t: to } }))).toEqual(bad ? ['error map-mix'] : []);
    }
  });

  it('map-mix: a map cannot be the main graph (instead of no-output)', () => {
    expect(codes(validateProject({ graphs: { main: map() }, nodeTypes: {}, main: 'main' }))).toEqual(['error map-mix']);
    expect(codes(validateProject({ graphs: { main: mkGraph([]), m: map() }, nodeTypes: {}, main: 'main' }))).toEqual(['warning no-output']);
  });

  it('recursion through maps is still an error', () => {
    const a = map(mkNode('s', 'subgraph', ['from'], ['to'], { graph: 'm' }));
    expect(codes(run(a))).toEqual(['error subgraph-recursion']);
  });

  it('map-link-missing (info): a graph, a node or a link that is not there', () => {
    const g = map(idea('a', { became: ['main', 'main#x', 'main#gone', 'gone', 'a b', 'm#a'] }));
    const ds = run(g, { graphs: { main: mkGraph([mkNode('x', 'comment')]) } });
    expect(codes(ds)).toEqual(Array(3).fill('info map-link-missing'));
    expect(ds.map((d) => d.message)).toEqual([
      'Node "a" became "main#gone", but graph "main" has no node "gone"',
      'Node "a" became "gone", but there is no graph "gone"',
      'Node "a" became "a b", which is not a link like "main#echo" or "echo"',
    ]);
    expect(new Set(ds.map((d) => d.id)).size).toBe(3);
  });

  it('map-invalid-field (warning), not for empty values and not outside maps', () => {
    const nodes = [idea('a', { extra: { status: 'maybe', became: { x: 1 } } }), idea('b', { extra: { status: null, became: [] } }), idea('c', { status: 'idea', extra: { Status: 'x' } })];
    expect(run(map(...clone(nodes))).map((d) => [d.code, d.node])).toEqual([['map-invalid-field', 'a'], ['map-invalid-field', 'a']]);
    expect(codes(run(mkGraph(clone(nodes)), { nodeTypes: { idea: OWN_IDEA } }))).toEqual([]);
  });

  it('a port called like a map’s own is a duplicate', () => {
    const g = map(mkNode('i', 'graph-input', [], ['from']), mkNode('o', 'graph-output', ['from'], []), mkNode('j', 'graph-input', [], ['x']));
    expect(run(g).map((d) => [d.code, d.node])).toEqual([['graph-port-duplicate', 'i']]);
  });

  it('an empty idea is an info; an embed on an idea never ships', () => {
    expect(codes(run(map(idea('a', { action: ' ' }))))).toEqual(['info empty-action']);
    const file = `assets/${'0'.repeat(16)}-a.png`;
    const att = (role: 'embed' | 'reference') => map(idea('a', { attachments: [{ file, name: 'a.png', role }] }));
    expect(codes(run(att('embed')))).toEqual(['warning attachment-role-mismatch']);
    expect(run(att('reference'))).toEqual([]);
  });

  it('idea outside a map: the project’s own type as ever, else an unknown type that says where ideas belong', () => {
    const g = mkGraph([mkNode('a', 'idea', ['on'], ['element'], { action: 'x' }), mkNode('b', 'nope', [], [], { action: 'x' })]);
    expect(run(g, { nodeTypes: { idea: OWN_IDEA } }).map((d) => d.node)).toEqual(['b']);
    const [a, b] = run(g);
    expect(a).toMatchObject({ code: 'unknown-type', severity: 'error', id: 'validator:unknown-type:m:a:' });
    expect(a.message).toContain('ideas belong in a map');
    expect(b.message).not.toContain('map');
  });

  it('adding ideas keeps a map normalized', () => {
    let g: GraphDoc = map();
    for (let i = 0; i < 3; i++) g = addNode(g, createNode('idea', IDEA_DEF, { existingIds: g.nodes.map((n) => n.id) }));
    expect(g.nodes.map((n) => n.id)).toEqual(['idea1', 'idea2', 'idea3']);
    expect(normalizeGraph(g)).toBe(g);
    expect(g.kind).toBe('map');
  });
});
