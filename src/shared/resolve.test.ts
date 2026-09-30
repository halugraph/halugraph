import { resolveGraph, resolveProjectGraph } from './resolve';
import type { AssetInfo, GraphDoc, NodeTypeDef, ProjectContext } from './types';
import { mkGraph, mkNode, rawWire } from './testHelpers';

const slider: NodeTypeDef = {
  function: 'A slider',
  approach: 'input[type=range]',
  deliverables: 'value + element',
  preconditions: '',
  category: 'UI',
  inputs: [{ name: 'min' }],
  outputs: [{ name: 'value' }, { name: 'element' }],
};
const output: NodeTypeDef = { function: 'The app', approach: '', deliverables: '', preconditions: '' };

function voice(): GraphDoc {
  return rawWire(
    mkGraph([
      mkNode('f', 'graph-input', [], ['frequency'], { action: 'Pitch in Hz' }),
      mkNode('sub', 'subgraph', [], [], { graph: 'lib/osc' }),
      mkNode('o', 'graph-output', ['signal'], []),
    ]),
  );
}

function main(): GraphDoc {
  const g = mkGraph([
    mkNode('s1', 'ui/slider', ['min'], ['value', 'element'], { action: 'Pitch slider', position: { x: 1, y: 2 } }),
    mkNode('ff', 'freeform', ['in'], ['out'], { action: 'glue', function: 'F', approach: 'A', deliverables: 'D' }),
    mkNode('mystery', 'nope/unknown', [], [], { action: 'x' }),
    mkNode('v1', 'subgraph', ['frequency'], ['signal'], { graph: 'voice' }),
    mkNode('v2', 'subgraph', ['frequency'], ['signal'], { graph: 'voice' }),
    mkNode('app', 'output', ['content'], [], { action: 'App' }),
  ]);
  return rawWire(g, ['s1.value', 'v1.frequency'], ['s1.element', 'app.content']);
}

function ctx(graphs: Record<string, GraphDoc> = { main: main(), voice: voice(), 'lib/osc': mkGraph([]) }): ProjectContext {
  return { graphs, nodeTypes: { 'ui/slider': slider, output }, main: 'main' };
}

describe('resolveGraph', () => {
  it('inlines node type definitions', () => {
    const r = resolveGraph('main', ctx());
    const s1 = r.nodes.find((n) => n.id === 's1')!;
    expect(s1.definition).toEqual(slider);
    expect(s1).toMatchObject({ id: 's1', type: 'ui/slider', action: 'Pitch slider', position: { x: 1, y: 2 } });
    expect(r.nodes.find((n) => n.id === 'app')!.definition).toEqual(output);
  });

  it('builds an inline definition for freeform nodes', () => {
    const ff = resolveGraph('main', ctx()).nodes.find((n) => n.id === 'ff')!;
    expect(ff.definition).toEqual({ function: 'F', approach: 'A', deliverables: 'D', preconditions: '' });
  });

  it('uses null for unknown types (and special types without a definition file)', () => {
    const r = resolveGraph('main', ctx());
    expect(r.nodes.find((n) => n.id === 'mystery')!.definition).toBeNull();
    expect(r.nodes.find((n) => n.id === 'v1')!.definition).toBeNull();
  });

  it('includes name, description, edges and interface', () => {
    const g = voice();
    g.description = 'One synth voice';
    const r = resolveGraph('voice', ctx({ main: main(), voice: g, 'lib/osc': mkGraph([]) }));
    expect(r.name).toBe('voice');
    expect(r.description).toBe('One synth voice');
    expect(r.interface).toEqual({ inputs: [{ name: 'frequency', description: 'Pitch in Hz' }], outputs: [{ name: 'signal' }] });
    const m = resolveGraph('main', ctx());
    expect(m.edges.map((e) => e.id)).toEqual(['s1.0->v1.0', 's1.1->app.0']);
  });

  it('lists transitive dependencies depth-first, unique, excluding itself', () => {
    const r = resolveGraph('main', ctx());
    expect(r.dependencies).toEqual(['voice', 'lib/osc']);
    expect(r.subgraphs).toBeUndefined();
  });

  it('dependency order follows node order depth-first', () => {
    const call = (...t: string[]) => mkGraph(t.map((x, i) => mkNode(`c${i}`, 'subgraph', [], [], { graph: x })));
    const c = ctx({ root: call('a', 'd'), a: call('b', 'c'), b: call('c'), c: mkGraph([]), d: call('a') });
    expect(resolveGraph('root', c).dependencies).toEqual(['a', 'b', 'c', 'd']);
  });

  it('skips unknown / empty subgraph targets and terminates on cycles', () => {
    const call = (...t: string[]) => mkGraph(t.map((x, i) => mkNode(`c${i}`, 'subgraph', [], [], { graph: x })));
    const c = ctx({ a: call('b', 'nope', ''), b: call('a', 'b') });
    expect(resolveGraph('a', c).dependencies).toEqual(['b']);
    expect(resolveGraph('b', c).dependencies).toEqual(['a']);
  });

  it('includes validator diagnostics for this graph', () => {
    const r = resolveGraph('main', ctx());
    expect(r.diagnostics.some((d) => d.code === 'unknown-type' && d.node === 'mystery')).toBe(true);
    expect(r.diagnostics.every((d) => d.graph === 'main')).toBe(true);
  });

  it('throws for an unknown graph (own properties only)', () => {
    expect(() => resolveGraph('nope', ctx())).toThrow('unknown graph: nope');
    expect(() => resolveGraph('constructor', ctx())).toThrow('unknown graph: constructor');
  });

  it('does not share mutable structure with the input', () => {
    const c = ctx();
    const r = resolveGraph('main', c);
    r.nodes[0].inputs[0].connection.push('x.y');
    (r.nodes[0].definition as NodeTypeDef).function = 'changed';
    expect(c.graphs.main.nodes[0].inputs[0].connection).toEqual([]);
    expect(slider.function).toBe('A slider');
  });

  it('is JSON-serializable', () => {
    const r = resolveGraph('main', ctx());
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });
});

describe('resolveProjectGraph', () => {
  it('resolves every transitive dependency into subgraphs', () => {
    const r = resolveProjectGraph('main', ctx());
    expect(Object.keys(r.subgraphs!)).toEqual(['voice', 'lib/osc']);
    expect(r.subgraphs!.voice.name).toBe('voice');
    expect(r.subgraphs!.voice.dependencies).toEqual(['lib/osc']);
    expect(r.subgraphs!.voice.subgraphs).toBeUndefined();
    expect(r.subgraphs!['lib/osc'].nodes).toEqual([]);
  });

  it('terminates with cycles', () => {
    const call = (...t: string[]) => mkGraph(t.map((x, i) => mkNode(`c${i}`, 'subgraph', [], [], { graph: x })));
    const c = ctx({ a: call('b'), b: call('c'), c: call('a', 'c') });
    const r = resolveProjectGraph('a', c);
    expect(r.dependencies).toEqual(['b', 'c']);
    expect(Object.keys(r.subgraphs!)).toEqual(['b', 'c']);
    expect(r.diagnostics.some((d) => d.code === 'subgraph-recursion')).toBe(true);
  });

  it('has an empty subgraphs map without dependencies', () => {
    expect(resolveProjectGraph('lib/osc', ctx()).subgraphs).toEqual({});
  });

  it('throws for an unknown graph', () => {
    expect(() => resolveProjectGraph('nope', ctx())).toThrow('unknown graph: nope');
  });
});

describe('custom ports in resolved graphs (spec §7.3)', () => {
  function project(): ProjectContext {
    const g = mkGraph([
      mkNode('s1', 'ui/slider', ['min', 'wobble'], ['value', 'element', 'peak'], { action: 'x' }),
      mkNode('ff', 'freeform', ['in'], [], { function: 'F' }),
      mkNode('v1', 'subgraph', ['frequency', 'detune'], ['signal'], { graph: 'voice' }),
      mkNode('gi', 'graph-input', [], ['cue']),
      mkNode('note', 'comment', [], []),
    ]);
    g.nodes[0].inputs[1].description = 'How much the knob shakes';
    return { graphs: { main: g, voice: voice(), 'lib/osc': mkGraph([]) }, nodeTypes: { 'ui/slider': slider }, main: 'main' };
  }

  it('marks custom ports with custom: true and keeps their descriptions; defined ports carry no flag', () => {
    const r = resolveGraph('main', project());
    const s1 = r.nodes.find((n) => n.id === 's1')!;
    expect(s1.inputs.map((p) => p.custom)).toEqual([undefined, true]);
    expect(s1.inputs[1]).toEqual({ name: 'wobble', connection: [], description: 'How much the knob shakes', custom: true });
    expect(s1.outputs.map((p) => p.custom)).toEqual([undefined, undefined, true]);
    expect('custom' in s1.inputs[0]).toBe(false);
  });

  it('subgraph ports that mirror the target interface are defined; extra ones are custom', () => {
    const v1 = resolveGraph('main', project()).nodes.find((n) => n.id === 'v1')!;
    expect(v1.inputs.map((p) => p.custom)).toEqual([undefined, true]);
    expect(v1.outputs.map((p) => p.custom)).toEqual([undefined]);
  });

  it('freeform ports are custom; graph-input / comment ports never are', () => {
    const r = resolveGraph('main', project());
    expect(r.nodes.find((n) => n.id === 'ff')!.inputs[0].custom).toBe(true);
    expect(r.nodes.find((n) => n.id === 'gi')!.outputs[0].custom).toBeUndefined();
  });

  it('does not change the project (flags live on the fresh copy only)', () => {
    const p = project();
    const before = JSON.stringify(p);
    resolveProjectGraph('main', p);
    expect(JSON.stringify(p)).toBe(before);
  });
});

describe('attachments in resolved graphs (M3, spec §12)', () => {
  const H = '3f9a2c1be07d44aa';
  const F = (name: string) => `assets/${H}-${name}`;
  const SHA = `${H}${'0'.repeat(48)}`;

  function project(assets?: Record<string, AssetInfo>): ProjectContext {
    const g = mkGraph([
      mkNode('img', 'media/image', [], ['element'], {
        action: 'Show the hero picture',
        attachments: [
          { file: F('hero.png'), name: 'hero', role: 'embed', description: 'the hero shot', extra: { alt: 'A hero' } },
          { file: F('layout.sketch.png'), name: 'layout', role: 'reference', mime: 'image/png' },
          { file: F('gone.wav'), name: 'gone', role: 'reference', mime: 'audio/wav' },
        ],
      }),
      mkNode('plain', 'ui/slider', ['min'], ['value'], { action: 'x' }),
    ]);
    return { graphs: { main: g }, nodeTypes: { 'ui/slider': slider }, main: 'main', ...(assets ? { assets } : {}) };
  }

  it('lists each node\'s attachments with file facts (size, image size, duration) and fills a missing MIME type', () => {
    const assets: Record<string, AssetInfo> = {
      [F('hero.png')]: { file: F('hero.png'), size: 2048, mime: 'image/png', sha256: SHA, width: 640, height: 480 },
      [F('layout.sketch.png')]: { file: F('layout.sketch.png'), size: 999, mime: 'image/png', sha256: SHA, width: 800, height: 600 },
    };
    const r = resolveGraph('main', project(assets));
    expect(r.nodes[0].attachments).toEqual([
      { file: F('hero.png'), name: 'hero', role: 'embed', mime: 'image/png', description: 'the hero shot', extra: { alt: 'A hero' }, size: 2048, width: 640, height: 480 },
      { file: F('layout.sketch.png'), name: 'layout', role: 'reference', mime: 'image/png', size: 999, width: 800, height: 600 },
      { file: F('gone.wav'), name: 'gone', role: 'reference', mime: 'audio/wav' },
    ]);
  });

  it('audio / video durations are carried', () => {
    const assets: Record<string, AssetInfo> = { [F('gone.wav')]: { file: F('gone.wav'), size: 10, mime: 'audio/wav', sha256: SHA, duration: 2.5 } };
    expect(resolveGraph('main', project(assets)).nodes[0].attachments![2]).toMatchObject({ size: 10, duration: 2.5 });
  });

  it('without assets: the node\'s entries as they are', () => {
    const c = project();
    expect(resolveGraph('main', c).nodes[0].attachments).toEqual(c.graphs.main.nodes[0].attachments);
  });

  it('omitted on nodes without attachments', () => {
    const r = resolveGraph('main', project({}));
    expect('attachments' in r.nodes[1]).toBe(false);
  });

  it('never exposes asset facts for inherited keys', () => {
    const c = project({});
    c.graphs.main.nodes[0].attachments = [{ file: 'assets/0000000000000000-constructor', name: 'x', role: 'reference' }];
    expect(resolveGraph('main', c).nodes[0].attachments).toEqual([{ file: 'assets/0000000000000000-constructor', name: 'x', role: 'reference' }]);
  });

  it('leaves out attachments whose file is not an asset path — the agent never gets a path it could be tricked into opening', () => {
    const c = project({});
    const evil = ['../../../.ssh/id_rsa', '/etc/passwd', 'constructor', `assets/${H}-a/../../x`, `assets\\${H}-a.png`];
    c.graphs.main.nodes[0].attachments = [...evil.map((file, i) => ({ file, name: `e${i}`, role: 'reference' as const })), { file: F('ok.png'), name: 'ok', role: 'reference' }];
    c.graphs.main.nodes[1].attachments = evil.map((file, i) => ({ file, name: `e${i}`, role: 'embed' as const }));
    const r = resolveGraph('main', c);
    expect(r.nodes[0].attachments).toEqual([{ file: F('ok.png'), name: 'ok', role: 'reference' }]);
    expect('attachments' in r.nodes[1]).toBe(false);
    // …and the diagnostics say which ones (by name)
    expect(r.diagnostics.filter((d) => d.code === 'invalid-attachment-path').map((d) => `${d.node}/${d.attachment}`)).toEqual([
      ...evil.map((_, i) => `img/e${i}`),
      ...evil.map((_, i) => `plain/e${i}`),
    ]);
  });

  it('is fresh data (mutating it does not touch the project)', () => {
    const c = project({});
    const r = resolveGraph('main', c);
    r.nodes[0].attachments![0].name = 'changed';
    (r.nodes[0].attachments![0].extra as Record<string, unknown>).alt = 'changed';
    expect(c.graphs.main.nodes[0].attachments![0]).toMatchObject({ name: 'hero', extra: { alt: 'A hero' } });
  });

  it('subgraphs resolved through resolveProjectGraph carry theirs too', () => {
    const c = project({});
    c.graphs.lib = mkGraph([mkNode('snd', 'media/audio', [], [], { attachments: [{ file: F('beat.wav'), name: 'beat', role: 'embed' }] })]);
    c.graphs.main.nodes.push(mkNode('call', 'subgraph', [], [], { graph: 'lib' }));
    expect(resolveProjectGraph('main', c).subgraphs!.lib.nodes[0].attachments).toEqual([{ file: F('beat.wav'), name: 'beat', role: 'embed' }]);
  });
});
